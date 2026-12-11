// Menu Import (GLOSSARY.md, ADR-0009): the owner or an admin uploads Menu
// Sources and starts an import; the reply comes at once with an Import Draft
// that is `reading`, and the menu reader fills it in the background, on
// Render or in-process, never inside the request (ADR-0005).
import mongoose from "mongoose";
import { z } from "zod";
import ImportDraft, { DRAFT_LIFETIME_MS, SOURCE_KINDS } from "./importDraft.model.js";
import Category from "../categories/category.model.js";
import MenuItem from "../menu/menuItem.model.js";
import { publishMenuItem } from "../menu/menu.service.js";
import { categoriesById, findCategory } from "../categories/category.service.js";
import { assertMenuReaderConfigured, readMenu } from "./menuReader.js";
import { AppError, isDuplicateKey } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { captureException, logger } from "../../shared/logger.js";
import { postToRender, runsOnVercel } from "../../shared/renderChannel.js";
import {
  destroyImage,
  importsFolder,
  isUploadIn,
  MENU_SOURCE_FORMATS,
  MENU_SOURCE_MAX_BYTES,
} from "../../shared/cloudinary.js";

// How long one reader keeps a draft to itself; a Claude read takes minutes.
export const READ_LOCK_MS = 10 * 60 * 1000;
const MAX_SOURCES = 10;

const startSchema = z.object({
  sources: z
    .array(
      z.object({
        url: z.string().min(1),
        kind: z.enum(SOURCE_KINDS),
        bytes: z.number().int().positive().max(MENU_SOURCE_MAX_BYTES),
        name: z.string().trim().min(1).max(200),
      })
    )
    .min(1, "Add at least one menu photo")
    .max(MAX_SOURCES, `Add at most ${MAX_SOURCES} menu photos`),
});

let destroyer = destroyImage;
// For tests: replace (or with null, restore) how Menu Sources are deleted.
export const setSourceDestroyer = (fn) => {
  destroyer = fn || destroyImage;
};

// Menu Sources leave our storage once their draft is done (ADR-0009). A
// failure only logs: the draft is gone either way.
const destroySources = async (draft) => {
  const results = await Promise.allSettled((draft?.sources || []).map((source) => destroyer(source.url)));
  for (const result of results) {
    if (result.status === "rejected") {
      logger.warn({ draftId: String(draft._id), err: result.reason?.message }, "menu source not deleted");
    }
  }
};

export const serializeDraft = (draft) => ({
  id: String(draft._id),
  status: draft.status,
  sources: draft.sources.map(({ url, kind, bytes, name }) => ({ url, kind, bytes, name })),
  items: draft.items.map(({ _id, title, description, priceCents, categoryId, included }) => ({
    id: String(_id),
    title,
    description: description ?? null,
    priceCents: priceCents ?? null,
    categoryId: categoryId ? String(categoryId) : null,
    included: included !== false,
  })),
  createdAt: draft.createdAt,
  expiresAt: draft.expiresAt,
});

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

export const startMenuImport = async (restaurantId, input) => {
  const { sources } = parseOrThrow(startSchema, input || {});
  const folder = importsFolder(restaurantId);
  const outside = sources.findIndex((source) => !isUploadIn(source.url, { folder, formats: MENU_SOURCE_FORMATS }));
  if (outside !== -1) {
    throw new AppError("VALIDATION", "Upload the menu photos here", 400, {
      fields: { [`sources.${outside}.url`]: "Upload the menu photos here" },
    });
  }
  assertMenuReaderConfigured();

  // A failed, confirmed or expired draft is no longer open: it makes way for
  // this one. A confirmed draft's sources are already gone.
  const stale = await ImportDraft.findOneAndDelete({
    restaurantId,
    $or: [{ status: { $in: ["failed", "confirmed"] } }, { expiresAt: { $lte: new Date() } }],
  }).lean();
  if (stale && stale.status !== "confirmed") await destroySources(stale);

  let draft;
  try {
    draft = await ImportDraft.create({
      restaurantId,
      status: "reading",
      sources,
      expiresAt: new Date(Date.now() + DRAFT_LIFETIME_MS),
    });
  } catch (error) {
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
  const draft = await ImportDraft.findOneAndDelete(openFilter(restaurantId)).lean();
  if (!draft) throw notFound();
  await destroySources(draft);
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
  })
  .partial()
  .strict();

// Corrects one item of the open, `ready` draft: its title, description,
// price, category (an existing one of this restaurant) or whether it is left
// out. Returns the whole draft, as the owner and admins now see it.
export const editDraftItem = async (restaurantId, itemId, input) => {
  const changes = parseOrThrow(editItemSchema, input || {});
  if (changes.categoryId) {
    if (!(await findCategory(restaurantId, changes.categoryId))) {
      throw new AppError("VALIDATION", "Choose a category of this restaurant", 400, {
        fields: { categoryId: "Choose a category of this restaurant" },
      });
    }
  }
  const draft = await ImportDraft.findOne(openFilter(restaurantId)).lean();
  if (!draft) throw notFound();
  if (draft.status !== "ready") throw notEditable(draft);
  if (!mongoose.Types.ObjectId.isValid(String(itemId))) throw missingItem();

  const set = Object.fromEntries(Object.entries(changes).map(([field, value]) => [`items.$.${field}`, value]));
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

const chosen = (draft) => draft.items.filter((item) => item.included !== false);

// Every item not left out needs a price and a category of this restaurant
// before it can reach the menu (GLOSSARY.md, Import Draft).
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
    if (!item.categoryId || !categories.has(String(item.categoryId))) {
      fields[`items.${index}.categoryId`] = "Choose a category";
    }
  });
  if (Object.keys(fields).length > 0) {
    throw new AppError("VALIDATION", "Some items cannot be added to the menu yet", 400, { fields });
  }
};

const runTransaction = async (work) => {
  const mongoSession = await mongoose.startSession();
  try {
    return await mongoSession.withTransaction(() => work(mongoSession));
  } finally {
    await mongoSession.endSession();
  }
};

// Adds the open draft's items to the menu and marks it `confirmed`, all in one
// transaction: on any failure the menu is unchanged and the draft is still
// `ready`. A title already on the menu is skipped; an archived item with that
// title is restored with the draft's details. Every added or restored item is
// in stock, not popular and without image.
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
      const existing = await MenuItem.findOne({ restaurantId, title: item.title }).session(session).lean();
      if (!existing) {
        const [created] = await MenuItem.create([{ restaurantId, title: item.title, ...fields }], { session });
        changed.push(created);
        counts.added += 1;
      } else if (existing.archived) {
        changed.push(
          await MenuItem.findOneAndUpdate({ _id: existing._id, restaurantId }, { $set: fields }, { new: true, session })
        );
        counts.restored += 1;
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
  });

  for (const item of changed) publishMenuItem(restaurantId, item, categories);
  await destroySources(draft);
  return counts;
};

const text = (value) => (typeof value === "string" ? value.trim() : "");

// Keeps only what the API can stand behind: a title, a price that is a whole
// number of cents (or none), and a category of this restaurant (or none).
export const cleanItems = (raw, categoryIds) =>
  (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const title = text(entry.title);
    if (!title) return [];
    const { priceCents, categoryId } = entry;
    return [
      {
        title,
        description: text(entry.description) || null,
        priceCents: Number.isSafeInteger(priceCents) && priceCents >= 0 ? priceCents : null,
        categoryId: typeof categoryId === "string" && categoryIds.has(categoryId) ? categoryId : null,
      },
    ];
  });

// Takes a `reading` draft for this reader unless another reader holds it.
// The lock time is this reader's token: the result is saved only while it holds.
const claim = (draftId) => {
  const now = new Date();
  return ImportDraft.findOneAndUpdate(
    {
      _id: draftId,
      status: "reading",
      $or: [{ readLockedUntil: null }, { readLockedUntil: { $lt: now } }],
    },
    { $set: { readLockedUntil: new Date(now.getTime() + READ_LOCK_MS) } },
    { new: true }
  )
    .setOptions({ skipTenant: true })
    .lean();
};

// Reads one draft's Menu Sources with Claude and saves what it found. Returns
// the saved draft, or null when there was nothing to read (read already,
// another reader has it, discarded, or the lock ran out before saving).
export const readImportDraft = async (draftId) => {
  if (!mongoose.Types.ObjectId.isValid(String(draftId))) return null;
  const draft = await claim(draftId);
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

  let items;
  try {
    const categories = await Category.find({ restaurantId: draft.restaurantId }).select("name").sort({ position: 1 }).lean();
    const raw = await readMenu({
      sources: draft.sources,
      categories: categories.map((category) => ({ id: String(category._id), name: category.name })),
    });
    items = cleanItems(raw, new Set(categories.map((category) => String(category._id))));
  } catch (error) {
    logger.warn({ ...ids, err: error?.message }, "menu reading failed");
    if (error?.name !== "MenuReaderError") captureException(error);
    return save({ status: "failed" });
  }
  return save({ status: "ready", items });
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
