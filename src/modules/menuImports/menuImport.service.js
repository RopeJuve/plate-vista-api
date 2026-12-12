// Menu Import (GLOSSARY.md, ADR-0009): the owner or an admin uploads Menu
// Sources and starts an import; the reply comes at once with an Import Draft
// that is `reading`, and the menu reader fills it in the background, on
// Render or in-process, never inside the request (ADR-0005).
import mongoose from "mongoose";
import { z } from "zod";
import ImportDraft, { DRAFT_LIFETIME_MS, DUPLICATE_ACTIONS, SOURCE_KINDS } from "./importDraft.model.js";
import SourceDeletion from "./sourceDeletion.model.js";
import MenuImportStart, { IMPORT_LIMIT, IMPORT_LIMIT_WINDOW_MS } from "./menuImportStart.model.js";
import Category, { CATEGORY_NAME_COLLATION, STATIONS, VAT_RATES, defaultVatRate } from "../categories/category.model.js";
import MenuItem from "../menu/menuItem.model.js";
import { publishMenuItem } from "../menu/menu.service.js";
import { categoriesById, findCategory } from "../categories/category.service.js";
import { assertMenuReaderConfigured, readMenu } from "./menuReader.js";
import { AppError, isDuplicateKey } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { captureException, logger } from "../../shared/logger.js";
import { postToRender, runsOnVercel } from "../../shared/renderChannel.js";
import {
  destroyUpload,
  importsFolder,
  isUploadIn,
  MENU_SOURCE_MAX_BYTES,
} from "../../shared/cloudinary.js";

// How long one reader keeps a draft to itself; a Claude read takes minutes.
export const READ_LOCK_MS = 10 * 60 * 1000;
// After this many readers claimed a draft and none saved, the sweep marks it `failed`.
export const MAX_READ_ATTEMPTS = 3;
// The limits of one import, checked before anything is read.
const MAX_SOURCES = 10;
const MAX_PDF_PAGES = 10;

// Where Cloudinary keeps each kind of Menu Source, and in which formats: a
// PDF or HEIC photo is an image, a spreadsheet a raw file.
const SOURCE_UPLOADS = {
  photo: { resourceTypes: ["image"], formats: ["jpg", "png", "webp", "heic"] },
  pdf: { resourceTypes: ["image"], formats: ["pdf"] },
  spreadsheet: { resourceTypes: ["raw"], formats: ["xlsx", "csv"] },
};

const startSchema = z.object({
  sources: z
    .array(
      z
        .object({
          url: z.string().min(1),
          kind: z.enum(SOURCE_KINDS),
          bytes: z.number().int().positive().max(MENU_SOURCE_MAX_BYTES, "A menu source can be at most 10 MB"),
          name: z.string().trim().min(1).max(200),
          pages: z.number().int().positive().max(MAX_PDF_PAGES, `A PDF can have at most ${MAX_PDF_PAGES} pages`).optional(),
        })
        .refine((source) => source.kind !== "pdf" || source.pages !== undefined, {
          message: "Give the PDF's page count",
          path: ["pages"],
        })
        .transform(({ pages, ...source }) => (source.kind === "pdf" ? { ...source, pages } : source))
    )
    .min(1, "Add at least one menu source")
    .max(MAX_SOURCES, `Add at most ${MAX_SOURCES} menu sources`),
});

let cloudinaryFetch;
// For tests: replace (or with null, restore) the fetch that deletes Menu
// Sources from Cloudinary.
export const setCloudinaryFetch = (fn) => {
  cloudinaryFetch = fn || undefined;
};

// Menu Sources leave our storage once their draft is confirmed, discarded or
// expired (ADR-0009). They are queued in the same transaction that ends the
// draft, so none is forgotten; deleting them comes after and never undoes it.
const queueSourceDeletions = (draft, session) =>
  SourceDeletion.insertMany(
    draft.sources.map(({ url }) => ({ restaurantId: draft.restaurantId, url })),
    { session }
  );

// Deletes queued Menu Sources from Cloudinary, oldest first. One that fails
// stays queued for the sweep. Never throws; resolves to how many were deleted.
const deleteQueuedSources = async (filter, limit = 0) => {
  let queued;
  try {
    queued = await SourceDeletion.find(filter).sort({ updatedAt: 1 }).limit(limit).setOptions({ skipTenant: true }).lean();
  } catch (error) {
    logger.warn({ err: error?.message }, "queued menu sources not read");
    return 0;
  }
  const deleted = await Promise.all(
    queued.map(async (entry) => {
      const own = { _id: entry._id, restaurantId: entry.restaurantId };
      try {
        await destroyUpload(entry.url, { fetch: cloudinaryFetch });
        await SourceDeletion.deleteOne(own);
        return true;
      } catch (error) {
        logger.warn(
          { restaurantId: String(entry.restaurantId), url: entry.url, err: error?.message },
          "menu source not deleted; the sweep retries"
        );
        await SourceDeletion.updateOne(own, {
          $inc: { attempts: 1 },
          $set: { lastError: String(error?.message ?? error) },
        }).catch(() => {});
        return false;
      }
    })
  );
  return deleted.filter(Boolean).length;
};

const deleteSourcesOf = (draft) =>
  deleteQueuedSources({ restaurantId: draft.restaurantId, url: { $in: draft.sources.map(({ url }) => url) } });

const runTransaction = async (work) => {
  const mongoSession = await mongoose.startSession();
  try {
    let result;
    await mongoSession.withTransaction(async () => {
      result = await work(mongoSession);
    });
    return result;
  } finally {
    await mongoSession.endSession();
  }
};

// Removes the draft matching `filter` (which names its restaurant) and, unless
// it was confirmed, its Menu Sources with it. Resolves to the removed draft.
const removeDraft = async (filter) => {
  const draft = await runTransaction(async (session) => {
    const removed = await ImportDraft.findOneAndDelete(filter).session(session).lean();
    if (removed && removed.status !== "confirmed") await queueSourceDeletions(removed, session);
    return removed;
  });
  if (draft && draft.status !== "confirmed") await deleteSourcesOf(draft);
  return draft;
};

export const serializeDraft = (draft) => ({
  id: String(draft._id),
  status: draft.status,
  failureReason: draft.status === "failed" ? (draft.failureReason ?? "error") : null,
  sources: draft.sources.map(({ url, kind, bytes, name, pages }) => ({
    url,
    kind,
    bytes,
    name,
    ...(kind === "pdf" ? { pages } : {}),
  })),
  items: draft.items.map(({ _id, title, description, priceCents, categoryId, included, duplicate }) => ({
    id: String(_id),
    title,
    description: description ?? null,
    priceCents: priceCents ?? null,
    categoryId: categoryId ? String(categoryId) : null,
    included: included !== false,
    duplicate: duplicate
      ? { menuItemId: String(duplicate.menuItemId), archived: duplicate.archived === true, action: duplicate.action }
      : null,
  })),
  proposedCategories: (draft.proposedCategories || []).map(({ _id, name, station, vatRate, confirmed }) => ({
    id: String(_id),
    name,
    station,
    vatRate,
    confirmed: confirmed === true,
  })),
  createdAt: draft.createdAt,
  expiresAt: draft.expiresAt,
});

// Titles match ignoring case and surrounding whitespace (GLOSSARY.md, Import
// Draft).
const titleKey = (title) => title.trim().toLowerCase();

// The restaurant's menu items, archived ones included, by title key. When two
// share a key, the active one is the match.
const menuByTitle = async (restaurantId, session) => {
  const items = await MenuItem.find({ restaurantId }, "title archived", { session }).lean();
  const byTitle = new Map();
  for (const item of items) {
    const key = titleKey(item.title);
    const known = byTitle.get(key);
    if (!known || (known.archived && !item.archived)) byTitle.set(key, item);
  }
  return byTitle;
};

// How a draft item with this title is marked: null when no menu item has it;
// an active match is skipped by default, an archived one restored.
const duplicateFor = (menu, title) => {
  const match = menu.get(titleKey(title));
  if (!match) return null;
  const archived = match.archived === true;
  return { menuItemId: match._id, archived, action: archived ? "restore" : "skip" };
};

const openFilter = (restaurantId, now = new Date()) => ({
  restaurantId,
  status: { $ne: "confirmed" },
  expiresAt: { $gt: now },
});

const notFound = () => new AppError("NOT_FOUND", "No menu import is open");

// Hands the reading to the background (ADR-0005). Tests swap
// `menuReading.requestReading` to see or hold the call.
export const menuReading = {
  requestReading: (draftId) => {
    const id = String(draftId);
    if (runsOnVercel()) {
      if (!postToRender("/internal/read-menu", { id }, { draftId: id })) {
        logger.warn({ draftId: id }, "menu reading ping skipped: Render is not configured");
      }
      return;
    }
    readImportDraftLater(id);
  },
};

// Each restaurant starts at most IMPORT_LIMIT Menu Imports in 24 hours, so
// one cannot use up the shared Claude budget (ADR-0009). The start is recorded
// first and then counted, so concurrent starts cannot all slip under the limit.
const recordImportStart = async (restaurantId, draftId) => {
  const start = await MenuImportStart.create({ restaurantId, draftId });
  const since = new Date(Date.now() - IMPORT_LIMIT_WINDOW_MS);
  const started = await MenuImportStart.countDocuments({ restaurantId, createdAt: { $gt: since } });
  if (started > IMPORT_LIMIT) {
    await MenuImportStart.deleteOne({ _id: start._id, restaurantId });
    throw new AppError(
      "MENU_IMPORT_LIMIT_REACHED",
      `A restaurant can start at most ${IMPORT_LIMIT} menu imports in 24 hours; try again later`,
      undefined,
      { limit: IMPORT_LIMIT }
    );
  }
  return start;
};

export const startMenuImport = async (restaurantId, input) => {
  const { sources } = parseOrThrow(startSchema, input || {});
  const folder = importsFolder(restaurantId);
  const outside = sources.findIndex((source) => !isUploadIn(source.url, { folder, ...SOURCE_UPLOADS[source.kind] }));
  if (outside !== -1) {
    const message = `Upload the menu sources here, as ${SOURCE_UPLOADS[sources[outside].kind].formats.join(", ")}`;
    throw new AppError("VALIDATION", message, 400, { fields: { [`sources.${outside}.url`]: message } });
  }
  assertMenuReaderConfigured();

  // A failed, confirmed or expired draft is no longer open: it makes way for
  // this one. A confirmed draft's sources were queued when it was confirmed.
  await removeDraft({
    restaurantId,
    $or: [{ status: { $in: ["failed", "confirmed"] } }, { expiresAt: { $lte: new Date() } }],
  });

  // Counted before the draft exists, so a start that is refused for an open
  // draft takes its count back.
  const draftId = new mongoose.Types.ObjectId();
  const start = await recordImportStart(restaurantId, draftId);
  let draft;
  try {
    draft = await ImportDraft.create({
      _id: draftId,
      restaurantId,
      status: "reading",
      sources,
      expiresAt: new Date(Date.now() + DRAFT_LIFETIME_MS),
    });
  } catch (error) {
    await MenuImportStart.deleteOne({ _id: start._id, restaurantId });
    if (isDuplicateKey(error)) {
      throw new AppError("IMPORT_DRAFT_OPEN", "A menu import is already open; discard it to start another");
    }
    throw error;
  }
  menuReading.requestReading(draft._id);
  return serializeDraft(draft);
};

export const getCurrentDraft = async (restaurantId) => {
  const draft = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (!draft) throw notFound();
  return serializeDraft(draft);
};

export const discardCurrentDraft = async (restaurantId) => {
  const draft = await removeDraft(openFilter(restaurantId));
  if (!draft) throw notFound();
};

const notReady = (draft) =>
  new AppError("INVALID_TRANSITION", "Only a ready menu import can be confirmed", undefined, {
    from: draft?.status ?? null,
    to: "confirmed",
  });

const notEditable = (draft) =>
  new AppError("INVALID_TRANSITION", "Only a ready menu import can be edited", undefined, {
    from: draft.status,
  });

const missingItem = () => new AppError("NOT_FOUND", "This item is not in the menu import");

const objectId = z.string().refine((value) => mongoose.Types.ObjectId.isValid(value), "Choose a category");

const editItemSchema = z
  .object({
    title: z.string().trim().min(1, "Add a title").max(200, "Title is too long"),
    description: z
      .string()
      .trim()
      .max(500, "Description is too long")
      .nullable()
      .transform((value) => value || null),
    priceCents: z
      .number({ error: "Price must be a whole number of cents" })
      .int("Price must be a whole number of cents")
      .positive("Price must be more than 0"),
    categoryId: objectId,
    included: z.boolean({ error: "Included must be true or false" }),
    duplicate: z.object({ action: z.enum(DUPLICATE_ACTIONS, { error: "Choose skip or update" }) }).strict(),
  })
  .partial()
  .strict();

const isProposed = (draft, categoryId) =>
  (draft.proposedCategories || []).some((category) => String(category._id) === String(categoryId));

const badDuplicateAction = (message) =>
  new AppError("VALIDATION", message, 400, { fields: { "duplicate.action": message } });

// The item's duplicate mark after an edit: a new title is matched against the
// menu again (keeping the chosen action while the match is the same menu item),
// and the chosen action must fit the match.
const editedDuplicate = async (restaurantId, item, changes) => {
  let duplicate = item.duplicate ?? null;
  if (changes.title !== undefined) {
    const match = duplicateFor(await menuByTitle(restaurantId), changes.title);
    const same = match && duplicate && String(match.menuItemId) === String(duplicate.menuItemId);
    duplicate = same ? { ...match, action: duplicate.action } : match;
  }
  const action = changes.duplicate?.action;
  if (action === undefined) return duplicate;
  if (!duplicate) throw badDuplicateAction("This item is not on the menu yet");
  if (duplicate.archived && action !== "restore") throw badDuplicateAction("An archived item can only be restored");
  if (!duplicate.archived && action === "restore") throw badDuplicateAction("Choose skip or update");
  return { ...duplicate, action };
};

// Corrects one item of the open, `ready` draft: its title, description,
// price, category (an existing one of this restaurant or one the draft
// proposes), whether it is left out, or what confirming does with the menu
// item of the same title. Returns the whole draft, as the owner and admins now
// see it.
export const editDraftItem = async (restaurantId, itemId, input) => {
  const changes = parseOrThrow(editItemSchema, input || {});
  const draft = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (!draft) throw notFound();
  if (draft.status !== "ready") throw notEditable(draft);
  if (changes.categoryId && !isProposed(draft, changes.categoryId)) {
    if (!(await findCategory(restaurantId, changes.categoryId))) {
      throw new AppError("VALIDATION", "Choose a category of this restaurant", 400, {
        fields: { categoryId: "Choose a category of this restaurant" },
      });
    }
  }
  if (!mongoose.Types.ObjectId.isValid(String(itemId))) throw missingItem();
  const item = draft.items.find((entry) => String(entry._id) === String(itemId));
  if (!item) throw missingItem();

  const { duplicate: _action, ...fields } = changes;
  if (changes.title !== undefined || changes.duplicate !== undefined) {
    fields.duplicate = await editedDuplicate(restaurantId, item, changes);
  }
  const set = Object.fromEntries(Object.entries(fields).map(([field, value]) => [`items.$.${field}`, value]));
  const saved = await ImportDraft.findOneAndUpdate(
    { _id: draft._id, ...openFilter(restaurantId), status: "ready", "items._id": itemId },
    { $set: set },
    { new: true }
  ).lean();
  if (saved) return serializeDraft(saved);
  const now = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (!now) throw notFound();
  if (now.status !== "ready") throw notEditable(now);
  throw missingItem();
};

const editCategorySchema = z
  .object({
    name: z
      .string({ error: "Name is required" })
      .trim()
      .min(1, "Name is required")
      .max(40, "Name must be at most 40 characters"),
    station: z.enum(STATIONS, { error: "Station must be kitchen or bar" }),
    vatRate: z.enum(VAT_RATES, { error: `VAT rate must be ${VAT_RATES.join(" or ")}` }),
  })
  .partial()
  .strict();

const missingCategory = () => new AppError("NOT_FOUND", "This category is not proposed by the menu import");

const nameTaken = (field = "name") =>
  new AppError("VALIDATION", "A category with this name already exists", 409, {
    fields: { [field]: "A category with this name already exists" },
  });

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

// Renames a proposed category of the open, `ready` draft or sets its Station
// and VAT Rate, and marks it confirmed. Its name stays unique among the
// restaurant's categories and the draft's other proposed ones, ignoring case.
export const editProposedCategory = async (restaurantId, categoryId, input) => {
  const changes = parseOrThrow(editCategorySchema, input || {});
  const draft = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (!draft) throw notFound();
  if (draft.status !== "ready") throw notEditable(draft);
  if (!mongoose.Types.ObjectId.isValid(String(categoryId)) || !isProposed(draft, categoryId)) throw missingCategory();
  if (changes.name) {
    const others = draft.proposedCategories.filter((category) => String(category._id) !== String(categoryId));
    const existing = await Category.findOne({ restaurantId, name: changes.name }).collation(CATEGORY_NAME_COLLATION).lean();
    if (existing || others.some((category) => sameName(category.name, changes.name))) throw nameTaken();
  }

  const set = Object.fromEntries(
    Object.entries({ ...changes, confirmed: true }).map(([field, value]) => [`proposedCategories.$.${field}`, value])
  );
  const saved = await ImportDraft.findOneAndUpdate(
    { _id: draft._id, ...openFilter(restaurantId), status: "ready", "proposedCategories._id": categoryId },
    { $set: set },
    { new: true }
  ).lean();
  if (saved) return serializeDraft(saved);
  const now = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (!now) throw notFound();
  if (now.status !== "ready") throw notEditable(now);
  throw missingCategory();
};

const chosen = (draft) => draft.items.filter((item) => item.included !== false);

// The proposed categories an item not left out uses, in the draft's order:
// confirming creates these and no others.
const usedProposals = (draft) => {
  const used = new Set(chosen(draft).map((item) => String(item.categoryId)));
  return (draft.proposedCategories || []).filter((category) => used.has(String(category._id)));
};

// Every item not left out needs a price and a category of this restaurant, or
// a confirmed proposed one, before it can reach the menu (GLOSSARY.md, Import
// Draft).
const assertConfirmable = (draft, categories) => {
  const unpriced = chosen(draft).filter((item) => item.priceCents == null);
  if (unpriced.length > 0) {
    throw new AppError("IMPORT_DRAFT_PRICE_MISSING", "Add a price to every item, or leave it out", undefined, {
      itemIds: unpriced.map((item) => String(item._id)),
    });
  }
  const fields = {};
  draft.items.forEach((item, index) => {
    if (item.included === false) return;
    if (!item.categoryId || !(categories.has(String(item.categoryId)) || isProposed(draft, item.categoryId))) {
      fields[`items.${index}.categoryId`] = "Choose a category";
    }
  });
  if (Object.keys(fields).length > 0) {
    throw new AppError("VALIDATION", "Some items cannot be added to the menu yet", 400, { fields });
  }
  const proposals = usedProposals(draft);
  const unconfirmed = proposals.filter((category) => category.confirmed !== true);
  if (unconfirmed.length > 0) {
    throw new AppError(
      "IMPORT_DRAFT_CATEGORY_UNCONFIRMED",
      "Confirm the Station and VAT rate of every new category",
      undefined,
      { categoryIds: unconfirmed.map((category) => String(category._id)) }
    );
  }
  const names = [...categories.values()].map((category) => category.name);
  const index = draft.proposedCategories.findIndex(
    (category) => proposals.includes(category) && names.some((name) => sameName(name, category.name))
  );
  if (index !== -1) throw nameTaken(`proposedCategories.${index}.name`);
};

// Creates the proposed categories in use, with the draft's ids so its items
// point at them, after the existing categories in menu order.
const createProposals = async (restaurantId, draft, session) => {
  const proposals = usedProposals(draft);
  if (proposals.length === 0) return;
  const last = await Category.findOne({ restaurantId }).sort({ position: -1 }).session(session).lean();
  let position = (last?.position ?? 0) + 1;
  try {
    await Category.create(
      proposals.map(({ _id, name, station, vatRate }) => ({ _id, restaurantId, name, station, vatRate, position: position++ })),
      { session, ordered: true }
    );
  } catch (error) {
    if (isDuplicateKey(error)) throw nameTaken();
    throw error;
  }
};

// Adds the open draft's items, and the proposed categories they use, to the
// menu and marks it `confirmed`, all in one transaction: on any failure the
// menu is unchanged and the draft is still `ready`. An item whose title is on
// the menu (ignoring case and surrounding whitespace) is skipped, unless the
// reviewer chose to update that menu item's price and description; an
// archived item with that title is restored with the draft's details. Every
// added or restored item is in stock, not popular and without image.
export const confirmCurrentDraft = async (restaurantId) => {
  const draft = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (draft?.status !== "ready") throw notReady(draft);
  const categories = await categoriesById(restaurantId);
  assertConfirmable(draft, categories);

  let counts;
  let changed;
  await runTransaction(async (session) => {
    counts = { added: 0, updated: 0, restored: 0, skipped: 0 };
    changed = [];
    await createProposals(restaurantId, draft, session);
    const menu = await menuByTitle(restaurantId, session);
    // Menu items this confirm already added, updated or restored: another
    // item with the same title is skipped.
    const touched = new Set();
    for (const item of chosen(draft)) {
      const fields = {
        description: item.description ?? "",
        priceCents: item.priceCents,
        categoryId: item.categoryId,
        image: null,
        popular: false,
        inStock: true,
        archived: false,
      };
      const key = titleKey(item.title);
      const existing = menu.get(key);
      const update = (set) => MenuItem.findOneAndUpdate({ _id: existing._id, restaurantId }, { $set: set }, { new: true, session });
      if (!existing) {
        const [created] = await MenuItem.create([{ restaurantId, title: item.title, ...fields }], { session });
        menu.set(key, created);
        touched.add(String(created._id));
        changed.push(created);
        counts.added += 1;
      } else if (touched.has(String(existing._id))) {
        counts.skipped += 1;
      } else if (existing.archived) {
        touched.add(String(existing._id));
        changed.push(await update(fields));
        counts.restored += 1;
      } else if (item.duplicate?.action === "update" && String(item.duplicate.menuItemId) === String(existing._id)) {
        touched.add(String(existing._id));
        changed.push(await update({ description: fields.description, priceCents: fields.priceCents }));
        counts.updated += 1;
      } else {
        counts.skipped += 1;
      }
    }
    const confirmed = await ImportDraft.findOneAndUpdate(
      { _id: draft._id, ...openFilter(restaurantId), status: "ready" },
      { $set: { status: "confirmed" } },
      { new: true, session }
    );
    if (!confirmed) throw notReady(await ImportDraft.findOne({ _id: draft._id, restaurantId }).lean());
    await queueSourceDeletions(draft, session);
  });

  const menuCategories = usedProposals(draft).length > 0 ? await categoriesById(restaurantId) : categories;
  for (const item of changed) publishMenuItem(restaurantId, item, menuCategories);
  await deleteSourcesOf(draft);
  return counts;
};

const text = (value) => (typeof value === "string" ? value.trim() : "");

// Keeps only what the API can stand behind: a title, a price that is a whole
// number of cents (or none), and a category of this restaurant, a proposed new
// one, or none. A proposed name matching an existing category ignoring case
// is that category; proposals with the same name are one proposed category.
// categories: [{ _id, name }].
export const cleanItems = (raw, categories) => {
  const existingIds = new Set(categories.map((category) => String(category._id)));
  const proposedCategories = [];
  const categoryFor = (categoryId, proposal) => {
    if (typeof categoryId === "string" && existingIds.has(categoryId)) return categoryId;
    const name = text(proposal?.name).slice(0, 40).trim();
    if (!name) return null;
    const existing = categories.find((category) => sameName(category.name, name));
    if (existing) return String(existing._id);
    let proposed = proposedCategories.find((category) => sameName(category.name, name));
    if (!proposed) {
      const station = STATIONS.includes(proposal.station) ? proposal.station : "kitchen";
      proposed = { _id: new mongoose.Types.ObjectId(), name, station, vatRate: defaultVatRate(station), confirmed: false };
      proposedCategories.push(proposed);
    }
    return String(proposed._id);
  };
  const items = (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const title = text(entry.title);
    if (!title) return [];
    const { priceCents } = entry;
    return [
      {
        title,
        description: text(entry.description) || null,
        priceCents: Number.isSafeInteger(priceCents) && priceCents >= 0 ? priceCents : null,
        categoryId: categoryFor(entry.categoryId, entry.proposedCategory),
      },
    ];
  });
  return { items, proposedCategories };
};

// Takes a `reading` draft for this reader unless another reader holds it.
// The lock time is this reader's token: the result is saved only while it holds.
const claim = (draftId, now) =>
  ImportDraft.findOneAndUpdate(
    {
      _id: draftId,
      status: "reading",
      $or: [{ readLockedUntil: null }, { readLockedUntil: { $lt: now } }],
    },
    { $set: { readLockedUntil: new Date(now.getTime() + READ_LOCK_MS) }, $inc: { readAttempts: 1 } },
    { new: true }
  )
    .setOptions({ skipTenant: true })
    .lean();

// Reads one draft's Menu Sources with Claude and saves what it found. Returns
// the saved draft, or null when there was nothing to read (read already,
// another reader has it, discarded, or the lock ran out before saving).
export const readImportDraft = async (draftId, { now = new Date() } = {}) => {
  if (!mongoose.Types.ObjectId.isValid(String(draftId))) return null;
  const draft = await claim(draftId, now);
  if (!draft) return null;
  const ids = { restaurantId: String(draft.restaurantId), draftId: String(draft._id) };
  const ours = { _id: draft._id, restaurantId: draft.restaurantId, status: "reading", readLockedUntil: draft.readLockedUntil };
  const save = async (fields) => {
    const saved = await ImportDraft.findOneAndUpdate(
      ours,
      { $set: { ...fields, readLockedUntil: null } },
      { new: true }
    ).lean();
    if (!saved) logger.warn(ids, "menu reading finished after its draft was discarded or taken over");
    return saved;
  };

  let read;
  try {
    const categories = await Category.find({ restaurantId: draft.restaurantId }).select("name").sort({ position: 1 }).lean();
    const raw = await readMenu({
      sources: draft.sources,
      categories: categories.map((category) => ({ id: String(category._id), name: category.name })),
    });
    read = cleanItems(raw, categories);
    const menu = await menuByTitle(draft.restaurantId);
    for (const item of read.items) item.duplicate = duplicateFor(menu, item.title);
  } catch (error) {
    const reason = error?.name === "MenuReaderUnavailableError" ? "unavailable" : "error";
    const ours = ["MenuReaderError", "MenuReaderUnavailableError"].includes(error?.name);
    // What went wrong, never the error object itself: it could carry what was
    // read from the Menu Sources. Only the reader's own messages are kept.
    logger.warn(
      { ...ids, reason, err: ours ? error.message : error?.name, status: error?.status },
      "menu reading failed"
    );
    if (!ours) captureException(error);
    return save({ status: "failed", failureReason: reason });
  }
  if (read.items.length === 0) {
    logger.info({ ...ids, reason: "no_items" }, "menu reading failed");
    const saved = await save({ status: "failed", failureReason: "no_items" });
    // A read that found nothing does not count towards the daily limit.
    if (saved) await MenuImportStart.deleteOne({ restaurantId: draft.restaurantId, draftId: draft._id });
    return saved;
  }
  return save({ status: "ready", ...read });
};

export const readImportDraftLater = (draftId) => {
  setImmediate(() => {
    Promise.resolve()
      .then(() => readImportDraft(draftId))
      .catch((error) => {
        logger.error({ draftId: String(draftId), err: error }, "menu reading crashed");
        captureException(error);
      });
  });
};

// Drafts not confirmed within their lifetime are removed with their sources.
const expireDrafts = async (now, limit) => {
  const expiredFilter = { status: { $ne: "confirmed" }, expiresAt: { $lte: now } };
  const due = await ImportDraft.find(expiredFilter)
    .select("_id restaurantId")
    .limit(limit)
    .setOptions({ skipTenant: true })
    .lean();
  let expired = 0;
  for (const { _id, restaurantId } of due) {
    try {
      if (await removeDraft({ ...expiredFilter, _id, restaurantId })) expired += 1;
    } catch (error) {
      logger.error({ restaurantId: String(restaurantId), draftId: String(_id), err: error }, "import draft not expired");
      captureException(error);
    }
  }
  return expired;
};

// One run of the menu import sweep (src/jobs/menuImportSweep.js): expires
// drafts not confirmed within 7 days, retries Menu Sources whose deletion
// failed, and reads again the drafts still `reading` after READ_LOCK_MS
// (their reader died or the ping to read them got lost), marking `failed`
// those that MAX_READ_ATTEMPTS readers did not finish.
export const sweepMenuImports = async ({ now = new Date(), limit = 20 } = {}) => {
  const expired = await expireDrafts(now, limit);
  const sourcesDeleted = await deleteQueuedSources({}, limit);

  const stuck = {
    status: "reading",
    expiresAt: { $gt: now },
    $or: [
      { readLockedUntil: { $lt: now } },
      { readLockedUntil: null, createdAt: { $lte: new Date(now.getTime() - READ_LOCK_MS) } },
    ],
  };
  const { modifiedCount: failed } = await ImportDraft.updateMany(
    { ...stuck, readAttempts: { $gte: MAX_READ_ATTEMPTS } },
    { $set: { status: "failed", failureReason: "error", readLockedUntil: null } }
  ).setOptions({ skipTenant: true });
  if (failed > 0) logger.warn({ count: failed }, "menu readings gave up after repeated timeouts");

  const due = await ImportDraft.find(stuck).select("_id").limit(limit).setOptions({ skipTenant: true }).lean();
  await Promise.all(
    due.map(({ _id }) =>
      readImportDraft(_id, { now }).catch((error) => {
        logger.error({ draftId: String(_id), err: error }, "menu reading crashed");
        captureException(error);
      })
    )
  );
  return { expired, sourcesDeleted, failed, reread: due.length };
};
