process.env.JWT_SECRET = "test-secret-menu-import";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateTableToken, generateToken, hashPassword } from "../../src/shared/auth.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Category from "../../src/modules/categories/category.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import ImportDraft from "../../src/modules/menuImports/importDraft.model.js";
import MenuImportStart from "../../src/modules/menuImports/menuImportStart.model.js";
import { capturedLogs, clearCapturedLogs } from "../../src/shared/logger.js";
import { setMenuReaderClient, setMenuSourceFetch } from "../../src/modules/menuImports/menuReader.js";
import { menuReading, readImportDraft } from "../../src/modules/menuImports/menuImport.service.js";
import { setCloudinaryFetch } from "../../src/modules/menuImports/menuImport.service.js";
import { createMenuImportSweep } from "../../src/jobs/menuImportSweep.js";
import { createFakeClaude } from "../support/fakeClaude.js";
import { xlsx } from "../support/xlsx.js";

const CLOUDINARY = {
  CLOUDINARY_CLOUD_NAME: "demo",
  CLOUDINARY_API_KEY: "key",
  CLOUDINARY_API_SECRET: "secret",
};

let replset;
let app;
let request;
let passwordHash;
let claude;
// The public ids Cloudinary was asked to destroy; while `cloudinaryDown`,
// every destroy fails.
let destroyed;
let cloudinaryDown;
const fakeCloudinaryFetch = async (url, init) => {
  assert.match(url, /^https:\/\/api\.cloudinary\.com\/v1_1\/demo\/(image|raw)\/destroy$/);
  if (cloudinaryDown) return { ok: false, status: 503 };
  destroyed.push(init.body.get("public_id"));
  return { ok: true, status: 200 };
};
// The spreadsheets the menu reader downloaded; each URL serves a small
// spreadsheet of its kind.
let downloaded;
const fakeSourceFetch = async (url) => {
  downloaded.push(url);
  const body = url.endsWith(".csv")
    ? Buffer.from("Titel;Preis\nPils 0,5 l;4,20\n")
    : xlsx([{ name: "Getränke", rows: [["Pils 0,5 l", 4.2]] }]);
  return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(body).buffer };
};
// A photo's public id: its path in the cloud, without version and extension.
const publicId = (source) => source.url.replace(/^.*\/v1712\//, "").replace(/\.[a-z]+$/, "");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
// The sweep as it would run at `at`.
const sweepAt = (at) => createMenuImportSweep({ now: () => at }).runOnce();
const readInProcess = menuReading.requestReading;

const staffOf = (restaurant, position) =>
  Employee.create({
    restaurantId: restaurant._id,
    employee: `${position}-${randomUUID().slice(0, 8)}`,
    email: `${position}-${randomUUID().slice(0, 8)}@example.com`,
    password: passwordHash,
    position,
    role: position === "bar" ? "staff" : position,
  });

const place = async () => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}` });
  const [drinks, mains] = await Category.create([
    { restaurantId: restaurant._id, name: "Drinks", station: "bar", position: 0 },
    { restaurantId: restaurant._id, name: "Mains", station: "kitchen", position: 1 },
  ]);
  const as = (token) => (method, path = "") =>
    request(app)[method](`/api/v1/menu-imports${path}`).set("Authorization", `Bearer ${token}`);
  const guest = generateTableToken({
    restaurantId: restaurant._id,
    tableId: "507f1f77bcf86cd799439011",
    sessionId: "507f1f77bcf86cd799439012",
  });
  return {
    restaurant,
    guest,
    drinks,
    mains,
    asOwner: as(generateToken(await staffOf(restaurant, "owner"))),
    asAdmin: as(generateToken(await staffOf(restaurant, "admin"))),
    asBar: as(generateToken(await staffOf(restaurant, "bar"))),
    asKitchen: as(generateToken(await staffOf(restaurant, "kitchen"))),
    asGuest: as(guest),
  };
};

const photo = (restaurant, name = "p1", ext = "jpg") => ({
  url: `https://res.cloudinary.com/demo/image/upload/v1712/plate-vista/${restaurant._id}/imports/${name}.${ext}`,
  kind: "photo",
  bytes: 120000,
  name: `${name}.${ext}`,
});
// Cloudinary stores a PDF as an image and reports its pages.
const pdf = (restaurant, name = "karte", pages = 2) => ({
  url: `https://res.cloudinary.com/demo/image/upload/v1712/plate-vista/${restaurant._id}/imports/${name}.pdf`,
  kind: "pdf",
  bytes: 800000,
  name: `${name}.pdf`,
  pages,
});
// Cloudinary stores a spreadsheet as a raw file, keeping its extension.
const spreadsheet = (restaurant, name = "karte", ext = "xlsx") => ({
  url: `https://res.cloudinary.com/demo/raw/upload/v1712/plate-vista/${restaurant._id}/imports/${name}.${ext}`,
  kind: "spreadsheet",
  bytes: 9000,
  name: `${name}.${ext}`,
});
const MB = 1024 * 1024;

// A draft's items as Claude's reply gives them: each has an id, starts
// included and matches no menu item.
const asRead = (items) =>
  items.map(({ id, included, duplicate, ...item }) => {
    assert.match(id, /^[a-f0-9]{24}$/);
    assert.equal(included, true);
    assert.equal(duplicate, null);
    return item;
  });

// Waits until the background step has read the draft.
const settled = async (as) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const res = await as("get", "/current");
    if (res.status !== 200 || res.body.status !== "reading") return res;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the draft was never read");
};

test.before(async () => {
  // Confirming a draft runs in a transaction, which needs a replica set.
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  await ImportDraft.syncIndexes();
  await MenuItem.syncIndexes();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  passwordHash = await hashPassword("supersecret1");
}, { timeout: 180000 });

test.beforeEach(() => {
  Object.assign(process.env, CLOUDINARY);
  claude = createFakeClaude();
  setMenuReaderClient(claude);
  menuReading.requestReading = readInProcess;
  destroyed = [];
  cloudinaryDown = false;
  setCloudinaryFetch(fakeCloudinaryFetch);
  downloaded = [];
  setMenuSourceFetch(fakeSourceFetch);
});

test.after(async () => {
  setMenuReaderClient(null);
  setMenuSourceFetch(null);
  setCloudinaryFetch(null);
  await disconnectDatabase();
  await replset?.stop();
});

test("owner and admin get an upload signature for the restaurant's imports folder: photos, PDFs and spreadsheets up to 10 MB", async () => {
  const { restaurant, asOwner, asAdmin } = await place();
  for (const as of [asOwner, asAdmin]) {
    const res = await as("post", "/upload-signature");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.folder, `plate-vista/${restaurant._id}/imports`);
    assert.equal(res.body.allowedFormats, "jpg,png,webp,heic,pdf,xlsx,csv");
    assert.equal(res.body.maxBytes, 10 * MB);
    assert.equal(res.body.cloudName, "demo");
    assert.match(res.body.signature, /^[a-f0-9]{40}$/);
  }
});

test("bar, kitchen and guests cannot use menu imports", async () => {
  const { restaurant, asBar, asKitchen, asGuest } = await place();
  for (const as of [asBar, asKitchen, asGuest]) {
    assert.equal((await as("post", "/upload-signature")).status, 403);
    assert.equal((await as("post").send({ sources: [photo(restaurant)] })).status, 403);
    assert.equal((await as("get", "/current")).status, 403);
    assert.equal((await as("delete", "/current")).status, 403);
    assert.equal((await as("post", "/current/confirm")).status, 403);
  }
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 0);
});

test("an import starts as reading and becomes ready with the items Claude read", async () => {
  const { restaurant, drinks, mains, asOwner, asAdmin } = await place();
  claude.hold();
  claude.replyWith({
    items: [
      { title: "Cola 0,3 l", description: null, priceCents: 350, categoryId: String(drinks._id) },
      { title: "Schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id) },
      { title: "Tagessuppe", description: null, priceCents: null, categoryId: null },
    ],
  });

  const sources = [photo(restaurant, "page1"), photo(restaurant, "page2", "png")];
  const started = await asOwner("post").send({ sources });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.status, "reading");
  assert.deepEqual(started.body.sources, sources);
  assert.deepEqual(started.body.items, []);

  const reading = await asAdmin("get", "/current");
  assert.equal(reading.status, 200);
  assert.equal(reading.body.id, started.body.id);
  assert.equal(reading.body.status, "reading");

  claude.release();
  const ready = await settled(asAdmin);
  assert.equal(ready.status, 200);
  assert.equal(ready.body.status, "ready");
  assert.deepEqual(asRead(ready.body.items), [
    { title: "Cola 0,3 l", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id) },
    { title: "Tagessuppe", description: null, priceCents: null, categoryId: null },
  ]);

  assert.equal(claude.calls.length, 1);
  const [params] = claude.calls;
  assert.equal(params.model, "claude-opus-5-5");
  assert.deepEqual(params.thinking, { type: "adaptive" });
  assert.equal(params.output_config.format.type, "json_schema");
  const content = params.messages[0].content;
  const images = content.filter((block) => block.type === "image").map((block) => block.source.url);
  assert.deepEqual(images, sources.map((source) => source.url));
  const text = content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  assert.ok(text.includes(String(drinks._id)) && text.includes("Mains"), "the reader is told the categories");
});

test("an import from a PDF, an XLSX, a CSV or a HEIC photo becomes ready", async () => {
  for (const sourceOf of [
    (restaurant) => pdf(restaurant),
    (restaurant) => spreadsheet(restaurant, "karte", "xlsx"),
    (restaurant) => spreadsheet(restaurant, "karte", "csv"),
    (restaurant) => photo(restaurant, "IMG_0001", "heic"),
  ]) {
    const { restaurant, asOwner } = await place();
    const source = sourceOf(restaurant);
    claude.replyWith({ items: [{ title: "Pils 0,5 l", description: null, priceCents: 420, categoryId: null }] });
    const started = await asOwner("post").send({ sources: [source] });
    assert.equal(started.status, 202, `${source.url}: ${JSON.stringify(started.body)}`);
    assert.deepEqual(started.body.sources, [source]);
    const ready = await settled(asOwner);
    assert.equal(ready.body.status, "ready", source.url);
    assert.deepEqual(asRead(ready.body.items), [{ title: "Pils 0,5 l", description: null, priceCents: 420, categoryId: null }]);
    assert.equal((await asOwner("delete", "/current")).status, 204);
  }
  assert.equal(claude.calls.length, 4);
  assert.equal(downloaded.length, 2, "the reader downloads the spreadsheets only");
});

test("too many sources, a source over 10 MB, a PDF over 10 pages or an unsupported type is refused before reading", async () => {
  const { restaurant, asOwner } = await place();
  const refused = {
    "11 sources": Array.from({ length: 11 }, (_, i) => photo(restaurant, `p${i}`)),
    "a photo over 10 MB": [{ ...photo(restaurant), bytes: 10 * MB + 1 }],
    "a spreadsheet over 10 MB": [{ ...spreadsheet(restaurant), bytes: 10 * MB + 1 }],
    "a PDF over 10 pages": [pdf(restaurant, "long", 11)],
    "a PDF without its pages": [{ ...pdf(restaurant), pages: undefined }],
    "a GIF": [photo(restaurant, "p1", "gif")],
    "a Word file": [{ ...spreadsheet(restaurant), url: spreadsheet(restaurant).url.replace(".xlsx", ".docx") }],
    "an old Excel file": [spreadsheet(restaurant, "karte", "xls")],
    "a spreadsheet stored as an image": [{ ...spreadsheet(restaurant), url: spreadsheet(restaurant).url.replace("/raw/", "/image/") }],
    "a PDF stored as a raw file": [{ ...pdf(restaurant), url: pdf(restaurant).url.replace("/image/", "/raw/") }],
    "a photo called a spreadsheet": [{ ...photo(restaurant), kind: "spreadsheet" }],
    "a PDF called a photo": [{ ...pdf(restaurant), kind: "photo" }],
  };
  for (const [what, sources] of Object.entries(refused)) {
    const res = await asOwner("post").send({ sources });
    assert.equal(res.status, 400, `${what}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, "VALIDATION", what);
  }
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal(claude.calls.length, 0);
  assert.deepEqual(downloaded, []);

  const atTheLimits = [
    ...Array.from({ length: 8 }, (_, i) => ({ ...photo(restaurant, `p${i}`), bytes: 10 * MB })),
    pdf(restaurant, "long", 10),
    spreadsheet(restaurant),
  ];
  assert.equal((await asOwner("post").send({ sources: atTheLimits })).status, 202);
  assert.equal((await settled(asOwner)).body.status, "ready");
  assert.equal((await asOwner("delete", "/current")).status, 204);
});

test("the model comes from configuration", async () => {
  const { restaurant, asOwner } = await place();
  process.env.MENU_READER_MODEL = "claude-sonnet-5-5";
  try {
    assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
    await settled(asOwner);
  } finally {
    delete process.env.MENU_READER_MODEL;
  }
  assert.equal(claude.calls[0].model, "claude-sonnet-5-5");
});

test("only one import is open at a time, also when two starts race", async () => {
  const { restaurant, asOwner, asAdmin } = await place();
  claude.hold();
  const first = await asOwner("post").send({ sources: [photo(restaurant)] });
  assert.equal(first.status, 202);
  const second = await asAdmin("post").send({ sources: [photo(restaurant, "p2")] });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "IMPORT_DRAFT_OPEN");
  claude.release();
  await settled(asOwner);
  assert.equal((await asAdmin("post").send({ sources: [photo(restaurant, "p3")] })).status, 409);

  const other = await place();
  const raced = await Promise.all([
    other.asOwner("post").send({ sources: [photo(other.restaurant, "a")] }),
    other.asAdmin("post").send({ sources: [photo(other.restaurant, "b")] }),
  ]);
  assert.deepEqual(raced.map((res) => res.status).sort(), [202, 409]);
  assert.equal(await ImportDraft.countDocuments({ restaurantId: other.restaurant._id }), 1);
});

test("sources outside the restaurant's imports folder are refused", async () => {
  const { restaurant, asOwner } = await place();
  const elsewhere = await place();
  const base = photo(restaurant);
  const refused = [
    { ...base, url: photo(elsewhere.restaurant).url },
    { ...base, url: base.url.replace("/imports/", "/menu/") },
    { ...base, url: base.url.replace("res.cloudinary.com/demo", "res.cloudinary.com/other") },
    { ...base, url: base.url.replace("https://", "http://") },
    { ...base, url: base.url.replace(".jpg", ".svg") },
    { ...base, url: `${base.url}?x=1` },
  ];
  for (const source of refused) {
    const res = await asOwner("post").send({ sources: [photo(restaurant, "ok"), source] });
    assert.equal(res.status, 400, source.url);
    assert.equal(res.body.code, "VALIDATION");
  }
  for (const body of [{}, { sources: [] }, { sources: [{ ...base, kind: "pdf" }] }, { sources: [{ ...base, bytes: -1 }] }]) {
    assert.equal((await asOwner("post").send(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 0);
});

test("discarding removes the open draft and its sources", async () => {
  const { restaurant, asOwner, asAdmin } = await place();
  assert.equal((await asOwner("get", "/current")).status, 404);
  assert.equal((await asOwner("delete", "/current")).status, 404);

  const source = photo(restaurant);
  assert.equal((await asOwner("post").send({ sources: [source] })).status, 202);
  await settled(asOwner);
  const res = await asAdmin("delete", "/current");
  assert.equal(res.status, 204);
  assert.equal((await asOwner("get", "/current")).status, 404);
  assert.deepEqual(destroyed, [publicId(source)]);
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant, "again")] })).status, 202);
});

test("categories from other restaurants are not kept and invalid entries are cleaned up", async () => {
  const { restaurant, drinks, asOwner } = await place();
  const elsewhere = await place();
  claude.replyWith({
    items: [
      { title: "Wasser", description: "", priceCents: 250, categoryId: String(elsewhere.drinks._id) },
      { title: "Bier", description: "Pils", priceCents: -100, categoryId: String(drinks._id) },
      { title: "Wein", description: null, priceCents: 4.5, categoryId: "not-an-id" },
      { title: "   ", description: null, priceCents: 300, categoryId: null },
      { description: "no title", priceCents: 300 },
      "nonsense",
      { title: "  Saft  ", description: "  frisch ", priceCents: "300", categoryId: String(drinks._id) },
    ],
  });
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  const ready = await settled(asOwner);
  assert.equal(ready.body.status, "ready");
  assert.deepEqual(asRead(ready.body.items), [
    { title: "Wasser", description: null, priceCents: 250, categoryId: null },
    { title: "Bier", description: "Pils", priceCents: null, categoryId: String(drinks._id) },
    { title: "Wein", description: null, priceCents: null, categoryId: null },
    { title: "Saft", description: "frisch", priceCents: null, categoryId: String(drinks._id) },
  ]);
});

test("a draft raced by two readers is read once", async () => {
  const { restaurant, asOwner } = await place();
  menuReading.requestReading = () => {};
  const started = await asOwner("post").send({ sources: [photo(restaurant)] });
  assert.equal(started.status, 202);
  claude.replyWith({ items: [{ title: "Pizza", description: null, priceCents: 900, categoryId: null }] });
  await Promise.all([readImportDraft(started.body.id), readImportDraft(started.body.id)]);
  assert.equal(claude.calls.length, 1);
  const ready = await asOwner("get", "/current");
  assert.equal(ready.body.status, "ready");
  assert.equal(ready.body.items.length, 1);
  await readImportDraft(started.body.id);
  assert.equal(claude.calls.length, 1, "a ready draft is not read again");
});

test("a read that fails or is refused leaves a failed draft that a new import replaces", async () => {
  const { restaurant, asOwner } = await place();
  for (const fail of [() => claude.failNext(), () => claude.refuseNext()]) {
    fail();
    assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
    const failed = await settled(asOwner);
    assert.equal(failed.status, 200);
    assert.equal(failed.body.status, "failed");
    assert.equal(failed.body.failureReason, "error");
    assert.deepEqual(failed.body.items, []);
  }
  const res = await asOwner("post").send({ sources: [photo(restaurant)] });
  assert.equal(res.status, 202);
  const ready = await settled(asOwner);
  assert.equal(ready.body.status, "ready");
  assert.equal(ready.body.failureReason, null);
  assert.equal((await asOwner("delete", "/current")).status, 204);
});

test("a read that finds no menu items leaves a draft failed with no_items", async () => {
  const { restaurant, asOwner } = await place();
  for (const items of [[], [{ title: "  ", description: null, priceCents: 100, categoryId: null }]]) {
    claude.replyWith({ items });
    assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
    const failed = await settled(asOwner);
    assert.equal(failed.status, 200);
    assert.equal(failed.body.status, "failed");
    assert.equal(failed.body.failureReason, "no_items");
    assert.deepEqual(failed.body.items, []);
  }
});

test("a read refused for the key, billing or the spending limit leaves a draft failed as unavailable", async () => {
  const { restaurant, asOwner } = await place();
  const outcomes = [
    { status: 401, type: "authentication_error" },
    { status: 402, type: "billing_error" },
    { status: 403, type: "permission_error" },
    { status: 429, type: "rate_limit_error", errorCode: "enforced_spend_limit_reached" },
  ];
  for (const outcome of outcomes) {
    claude.failNext(outcome);
    assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
    const failed = await settled(asOwner);
    assert.equal(failed.body.status, "failed", JSON.stringify(outcome));
    assert.equal(failed.body.failureReason, "unavailable", JSON.stringify(outcome));
    await asOwner("delete", "/current");
  }
  claude.failNext({ status: 429, type: "rate_limit_error" });
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  assert.equal((await settled(asOwner)).body.failureReason, "error", "a plain rate limit is a generic failure");
});

test("a key removed after the import started fails the read as unavailable", async () => {
  const { restaurant, asOwner } = await place();
  menuReading.requestReading = () => {};
  const started = await asOwner("post").send({ sources: [photo(restaurant)] });
  assert.equal(started.status, 202);
  const key = process.env.ANTHROPIC_API_KEY;
  setMenuReaderClient(null);
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await readImportDraft(started.body.id);
  } finally {
    if (key !== undefined) process.env.ANTHROPIC_API_KEY = key;
    setMenuReaderClient(claude);
  }
  const failed = await asOwner("get", "/current");
  assert.equal(failed.body.status, "failed");
  assert.equal(failed.body.failureReason, "unavailable");
});

test("without ANTHROPIC_API_KEY starting an import answers 503 MENU_IMPORT_UNAVAILABLE", async () => {
  const { restaurant, asOwner } = await place();
  const key = process.env.ANTHROPIC_API_KEY;
  setMenuReaderClient(null);
  delete process.env.ANTHROPIC_API_KEY;
  let res;
  try {
    res = await asOwner("post").send({ sources: [photo(restaurant)] });
  } finally {
    if (key !== undefined) process.env.ANTHROPIC_API_KEY = key;
  }
  assert.equal(res.status, 503, JSON.stringify(res.body));
  assert.equal(res.body.code, "MENU_IMPORT_UNAVAILABLE");
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 0);
});

// Starts an import, waits for its read and discards the draft.
const importOnce = async ({ restaurant, asOwner }, items) => {
  claude.replyWith({ items });
  const started = await asOwner("post").send({ sources: [photo(restaurant, randomUUID().slice(0, 8))] });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const read = await settled(asOwner);
  assert.equal((await asOwner("delete", "/current")).status, 204);
  return read.body;
};

test("the 6th import within 24 hours answers 429; imports that found no items don't count", async () => {
  const kitchen = await place();
  const pizza = [{ title: "Pizza", description: null, priceCents: 900, categoryId: null }];
  for (let count = 0; count < 3; count += 1) {
    assert.equal((await importOnce(kitchen, [])).failureReason, "no_items");
  }
  for (let count = 0; count < 5; count += 1) {
    assert.equal((await importOnce(kitchen, pizza)).status, "ready");
  }
  const sixth = await kitchen.asAdmin("post").send({ sources: [photo(kitchen.restaurant)] });
  assert.equal(sixth.status, 429, JSON.stringify(sixth.body));
  assert.equal(sixth.body.code, "MENU_IMPORT_LIMIT_REACHED");
  assert.equal(await ImportDraft.countDocuments({ restaurantId: kitchen.restaurant._id }), 0);

  const other = await place();
  assert.equal((await importOnce(other, pizza)).status, "ready", "the limit is per restaurant");

  // A day later the first imports no longer count.
  await MenuImportStart.collection.updateMany(
    { restaurantId: kitchen.restaurant._id },
    { $set: { createdAt: new Date(Date.now() - DAY - MINUTE) } }
  );
  assert.equal((await importOnce(kitchen, pizza)).status, "ready");
});

test("a failed draft does not count against nor block a new import, and a failed read logs no file contents", async () => {
  const { restaurant, asOwner } = await place();
  const sheet = spreadsheet(restaurant, "geheim", "csv");
  clearCapturedLogs();
  for (const fail of [() => claude.replyWith({ items: [] }), () => claude.failNext(), () => claude.failNext({ status: 401, type: "authentication_error" })]) {
    fail();
    assert.equal((await asOwner("post").send({ sources: [sheet] })).status, 202);
    assert.equal((await settled(asOwner)).body.status, "failed");
  }
  const logs = JSON.stringify(capturedLogs);
  for (const reason of ["no_items", "error", "unavailable"]) {
    assert.ok(logs.includes(`"reason":"${reason}"`), `the ${reason} failure is logged`);
  }
  for (const content of ["Pils", "Titel", "4,20"]) assert.equal(logs.includes(content), false, content);
  claude.replyWith({ items: [{ title: "Pils 0,5 l", description: null, priceCents: 420, categoryId: null }] });
  assert.equal((await asOwner("post").send({ sources: [sheet] })).status, 202);
  assert.equal((await settled(asOwner)).body.status, "ready");
});

test("an expired draft is not open: GET finds nothing and a new import can start", async () => {
  const { restaurant, asOwner } = await place();
  const started = await asOwner("post").send({ sources: [photo(restaurant)] });
  await settled(asOwner);
  await ImportDraft.updateOne(
    { _id: started.body.id, restaurantId: restaurant._id },
    { $set: { expiresAt: new Date(Date.now() - 1000) } }
  );
  assert.equal((await asOwner("get", "/current")).status, 404);
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant, "new")] })).status, 202);
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 1);
});

// Starts an import and waits until Claude's items are in a `ready` draft.
const readyDraft = async ({ restaurant, asOwner }, items) => {
  claude.replyWith({ items });
  const started = await asOwner("post").send({ sources: [photo(restaurant, randomUUID().slice(0, 8))] });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const ready = await settled(asOwner);
  assert.equal(ready.body.status, "ready");
  return ready.body;
};

const guestMenu = async ({ guest }) =>
  (await request(app).get("/api/v1/menu-items").set("Authorization", `Bearer ${guest}`)).body.map((item) => item.title);
const publicMenu = async ({ restaurant }) =>
  (await request(app).get(`/api/v1/r/${restaurant.slug}/menu-items`)).body.map((item) => item.title);

test("confirming a ready draft adds its items to their categories, in stock, not popular, without image", async () => {
  const place1 = await place();
  const { restaurant, drinks, mains, asOwner, asAdmin } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola 0,3 l", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id) },
  ]);
  assert.deepEqual(await guestMenu(place1), []);
  assert.deepEqual(await publicMenu(place1), []);

  const res = await asAdmin("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 2, updated: 0, restored: 0, skipped: 0 });

  const items = await MenuItem.find({ restaurantId: restaurant._id }).sort({ title: 1 }).lean();
  assert.deepEqual(
    items.map(({ title, description, priceCents, categoryId, inStock, popular, image, archived }) => ({
      title,
      description,
      priceCents,
      categoryId: String(categoryId),
      inStock,
      popular,
      image,
      archived,
    })),
    [
      { title: "Cola 0,3 l", description: "", priceCents: 350, categoryId: String(drinks._id), inStock: true, popular: false, image: null, archived: false },
      { title: "Schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id), inStock: true, popular: false, image: null, archived: false },
    ]
  );
  assert.deepEqual(await guestMenu(place1), ["Cola 0,3 l", "Schnitzel"]);
  assert.deepEqual(await publicMenu(place1), ["Cola 0,3 l", "Schnitzel"]);

  assert.equal((await asOwner("get", "/current")).status, 404);
  assert.ok(destroyed.includes(publicId(draft.sources[0])), "the Menu Sources are deleted once confirmed");
  assert.equal((await asOwner("post", "/current/confirm")).status, 409, "a confirmed draft is not confirmed again");
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant, "next")] })).status, 202);
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 1);
});

test("items whose title is on the menu are skipped and archived ones are restored", async () => {
  const place1 = await place();
  const { restaurant, drinks, mains, asOwner } = place1;
  await MenuItem.create([
    { restaurantId: restaurant._id, title: "Cola 0,3 l", priceCents: 300, categoryId: drinks._id, popular: true },
    {
      restaurantId: restaurant._id,
      title: "Schnitzel",
      description: "alt",
      priceCents: 1200,
      categoryId: drinks._id,
      image: "https://res.cloudinary.com/demo/image/upload/old.jpg",
      popular: true,
      inStock: false,
      archived: true,
    },
  ]);
  await readyDraft(place1, [
    { title: "Cola 0,3 l", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id) },
    { title: "Wasser", description: null, priceCents: 250, categoryId: String(drinks._id) },
    { title: "Wasser", description: null, priceCents: 260, categoryId: String(drinks._id) },
  ]);

  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 1, updated: 0, restored: 1, skipped: 2 });

  const cola = await MenuItem.findOne({ restaurantId: restaurant._id, title: "Cola 0,3 l" }).lean();
  assert.equal(cola.priceCents, 300, "a skipped item is left as it was");
  assert.equal(cola.popular, true);
  const schnitzel = await MenuItem.findOne({ restaurantId: restaurant._id, title: "Schnitzel" }).lean();
  assert.deepEqual(
    {
      description: schnitzel.description,
      priceCents: schnitzel.priceCents,
      categoryId: String(schnitzel.categoryId),
      inStock: schnitzel.inStock,
      popular: schnitzel.popular,
      image: schnitzel.image,
      archived: schnitzel.archived,
    },
    { description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id), inStock: true, popular: false, image: null, archived: false }
  );
  const wasser = await MenuItem.find({ restaurantId: restaurant._id, title: "Wasser" }).lean();
  assert.deepEqual(wasser.map((item) => item.priceCents), [250]);
});

// A restaurant's menu with an active "Cola 0,3 l" and an archived "Schnitzel".
const menuWithDuplicates = async ({ restaurant, drinks }) => {
  const [cola, schnitzel] = await MenuItem.create([
    { restaurantId: restaurant._id, title: "Cola 0,3 l", description: "alt", priceCents: 300, categoryId: drinks._id, popular: true },
    {
      restaurantId: restaurant._id,
      title: "Schnitzel",
      description: "alt",
      priceCents: 1200,
      categoryId: drinks._id,
      image: "https://res.cloudinary.com/demo/image/upload/old.jpg",
      popular: true,
      inStock: false,
      archived: true,
    },
  ]);
  return { cola, schnitzel };
};

test("a draft item whose title is on the menu, ignoring case and surrounding whitespace, is marked", async () => {
  const place1 = await place();
  const { drinks, mains, asOwner } = place1;
  const { cola, schnitzel } = await menuWithDuplicates(place1);
  const draft = await readyDraft(place1, [
    { title: "  COLA 0,3 L ", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id) },
    { title: "Wasser", description: null, priceCents: 250, categoryId: String(drinks._id) },
  ]);
  assert.deepEqual(
    draft.items.map(({ title, duplicate }) => ({ title, duplicate })),
    [
      { title: "COLA 0,3 L", duplicate: { menuItemId: String(cola._id), archived: false, action: "skip" } },
      { title: "schnitzel", duplicate: { menuItemId: String(schnitzel._id), archived: true, action: "restore" } },
      { title: "Wasser", duplicate: null },
    ]
  );
  assert.deepEqual((await asOwner("get", "/current")).body.items, draft.items);
});

test("by default an active match is skipped and an archived one restored with the imported details", async () => {
  const place1 = await place();
  const { restaurant, drinks, mains, asOwner } = place1;
  await menuWithDuplicates(place1);
  await readyDraft(place1, [
    { title: "cola 0,3 l", description: "neu", priceCents: 350, categoryId: String(mains._id) },
    { title: " SCHNITZEL ", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id) },
    { title: "Wasser", description: null, priceCents: 250, categoryId: String(drinks._id) },
  ]);

  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 1, updated: 0, restored: 1, skipped: 1 });

  const items = await MenuItem.find({ restaurantId: restaurant._id }).sort({ title: 1 }).lean();
  assert.deepEqual(
    items.map(({ title, description, priceCents, categoryId, archived, popular, inStock, image }) => ({
      title,
      description,
      priceCents,
      categoryId: String(categoryId),
      archived,
      popular,
      inStock,
      image,
    })),
    [
      { title: "Cola 0,3 l", description: "alt", priceCents: 300, categoryId: String(drinks._id), archived: false, popular: true, inStock: true, image: null },
      { title: "Schnitzel", description: "mit Pommes", priceCents: 1450, categoryId: String(mains._id), archived: false, popular: false, inStock: true, image: null },
      { title: "Wasser", description: "", priceCents: 250, categoryId: String(drinks._id), archived: false, popular: false, inStock: true, image: null },
    ]
  );
});

test("an active match switched to update has its price and description updated and keeps its title", async () => {
  const place1 = await place();
  const { restaurant, drinks, mains, asOwner, asAdmin } = place1;
  const { cola } = await menuWithDuplicates(place1);
  const draft = await readyDraft(place1, [
    { title: "COLA 0,3 l", description: "eiskalt", priceCents: 350, categoryId: String(mains._id) },
  ]);
  const path = `/current/items/${draft.items[0].id}`;

  const switched = await asOwner("patch", path).send({ duplicate: { action: "update" } });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.deepEqual(switched.body.items[0].duplicate, { menuItemId: String(cola._id), archived: false, action: "update" });
  assert.deepEqual((await asAdmin("get", "/current")).body.items[0].duplicate.action, "update");

  const res = await asAdmin("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 0, updated: 1, restored: 0, skipped: 0 });
  const items = await MenuItem.find({ restaurantId: restaurant._id, archived: false }).lean();
  assert.deepEqual(
    items.map(({ _id, title, description, priceCents, categoryId, popular }) => ({
      id: String(_id),
      title,
      description,
      priceCents,
      categoryId: String(categoryId),
      popular,
    })),
    [{ id: String(cola._id), title: "Cola 0,3 l", description: "eiskalt", priceCents: 350, categoryId: String(drinks._id), popular: true }]
  );
});

test("the duplicate action is refused when it does not fit the match", async () => {
  const place1 = await place();
  const { drinks, asOwner } = place1;
  await menuWithDuplicates(place1);
  const draft = await readyDraft(place1, [
    { title: "Cola 0,3 l", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Schnitzel", description: null, priceCents: 1450, categoryId: String(drinks._id) },
    { title: "Wasser", description: null, priceCents: 250, categoryId: String(drinks._id) },
  ]);
  const { Wasser, Schnitzel } = itemIds(draft);
  const Cola = itemIds(draft)["Cola 0,3 l"];

  for (const [itemId, body] of [
    [Wasser, { duplicate: { action: "update" } }],
    [Cola, { duplicate: { action: "restore" } }],
    [Cola, { duplicate: { action: "replace" } }],
    [Cola, { duplicate: "update" }],
    [Cola, { duplicate: { action: "update", menuItemId: String(drinks._id) } }],
    [Schnitzel, { duplicate: { action: "skip" } }],
    [Schnitzel, { duplicate: { action: "update" } }],
  ]) {
    const res = await asOwner("patch", `/current/items/${itemId}`).send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, "VALIDATION");
    assert.ok(res.body.details.fields["duplicate.action"] || res.body.details.fields.duplicate, JSON.stringify(res.body));
  }
  assert.deepEqual((await asOwner("get", "/current")).body.items, draft.items);

  assert.equal((await asOwner("patch", `/current/items/${Cola}`).send({ duplicate: { action: "update" } })).status, 200);
  const back = await asOwner("patch", `/current/items/${Cola}`).send({ duplicate: { action: "skip" } });
  assert.equal(back.status, 200);
  assert.equal(back.body.items[0].duplicate.action, "skip");
});

test("editing an item's title matches it again against the menu", async () => {
  const place1 = await place();
  const { drinks, asOwner } = place1;
  const { cola, schnitzel } = await menuWithDuplicates(place1);
  const draft = await readyDraft(place1, [{ title: "Limo", description: null, priceCents: 350, categoryId: String(drinks._id) }]);
  const path = `/current/items/${draft.items[0].id}`;

  const matched = await asOwner("patch", path).send({ title: " cola 0,3 L" });
  assert.equal(matched.status, 200, JSON.stringify(matched.body));
  assert.deepEqual(matched.body.items[0].duplicate, { menuItemId: String(cola._id), archived: false, action: "skip" });

  const both = await asOwner("patch", path).send({ title: "Schnitzel", duplicate: { action: "restore" } });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual(both.body.items[0].duplicate, { menuItemId: String(schnitzel._id), archived: true, action: "restore" });

  const unmatched = await asOwner("patch", path).send({ title: "Limo" });
  assert.equal(unmatched.body.items[0].duplicate, null);
});

test("only a ready draft can be confirmed", async () => {
  const place1 = await place();
  const { restaurant, asOwner } = place1;
  assert.equal((await asOwner("post", "/current/confirm")).status, 409, "no draft is open");

  claude.hold();
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  const reading = await asOwner("post", "/current/confirm");
  assert.equal(reading.status, 409);
  assert.equal(reading.body.code, "INVALID_TRANSITION");
  claude.release();
  await settled(asOwner);

  assert.equal((await asOwner("delete", "/current")).status, 204);
  assert.equal((await asOwner("post", "/current/confirm")).status, 409, "a discarded draft");

  claude.failNext();
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  assert.equal((await settled(asOwner)).body.status, "failed");
  assert.equal((await asOwner("post", "/current/confirm")).status, 409, "a failed draft");
  assert.equal(await MenuItem.countDocuments({ restaurantId: restaurant._id }), 0);
});

test("a draft with an item without price or category is not confirmed", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Tagessuppe", description: null, priceCents: null, categoryId: String(drinks._id) },
    { title: "Wein", description: null, priceCents: 500, categoryId: null },
  ]);
  const unpriced = await asOwner("post", "/current/confirm");
  assert.equal(unpriced.status, 409);
  assert.equal(unpriced.body.code, "IMPORT_DRAFT_PRICE_MISSING");
  assert.deepEqual(unpriced.body.details.itemIds, [draft.items[1].id]);

  assert.equal((await asOwner("patch", `/current/items/${draft.items[1].id}`).send({ priceCents: 400 })).status, 200);
  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "VALIDATION");
  assert.ok(res.body.details.fields["items.2.categoryId"]);
  assert.equal(await MenuItem.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal((await asOwner("get", "/current")).body.status, "ready");
});

test("a confirm that fails part-way leaves the menu unchanged and the draft ready", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner } = place1;
  await MenuItem.create({
    restaurantId: restaurant._id,
    title: "Bier",
    priceCents: 400,
    categoryId: drinks._id,
    archived: true,
    inStock: false,
  });
  await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Bier", description: null, priceCents: 450, categoryId: String(drinks._id) },
  ]);

  const markConfirmed = ImportDraft.findOneAndUpdate;
  ImportDraft.findOneAndUpdate = async () => {
    throw new Error("the database went away");
  };
  let res;
  try {
    res = await asOwner("post", "/current/confirm");
  } finally {
    ImportDraft.findOneAndUpdate = markConfirmed;
  }
  assert.equal(res.status, 500);
  const items = await MenuItem.find({ restaurantId: restaurant._id }).lean();
  assert.deepEqual(items.map(({ title, archived, priceCents }) => ({ title, archived, priceCents })), [
    { title: "Bier", archived: true, priceCents: 400 },
  ]);
  assert.equal((await asOwner("get", "/current")).body.status, "ready");
  assert.deepEqual(await guestMenu(place1), []);
  assert.deepEqual(destroyed, []);

  assert.deepEqual((await asOwner("post", "/current/confirm")).body, { added: 1, updated: 0, restored: 1, skipped: 0 });
});

// The draft's item ids, by title.
const itemIds = (draft) => Object.fromEntries(draft.items.map((item) => [item.title, item.id]));

test("owner and admin edit a draft item; the edit is saved and shared", async () => {
  const place1 = await place();
  const { drinks, mains, asOwner, asAdmin } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: null, categoryId: String(drinks._id) },
    { title: "Suppe", description: null, priceCents: 500, categoryId: null },
  ]);
  for (const item of draft.items) {
    assert.match(item.id, /^[a-f0-9]{24}$/);
    assert.equal(item.included, true, "every item starts included");
  }
  const { Cola, Suppe } = itemIds(draft);

  const edited = await asOwner("patch", `/current/items/${Cola}`).send({
    title: "  Cola 0,3 l ",
    description: "eiskalt",
    priceCents: 350,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual(edited.body.items[0], {
    id: Cola,
    title: "Cola 0,3 l",
    description: "eiskalt",
    priceCents: 350,
    categoryId: String(drinks._id),
    included: true,
    duplicate: null,
  });

  const moved = await asAdmin("patch", `/current/items/${Suppe}`).send({ categoryId: String(mains._id), included: false });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));

  const seen = await asAdmin("get", "/current");
  assert.deepEqual(seen.body.items, [
    { id: Cola, title: "Cola 0,3 l", description: "eiskalt", priceCents: 350, categoryId: String(drinks._id), included: true, duplicate: null },
    { id: Suppe, title: "Suppe", description: null, priceCents: 500, categoryId: String(mains._id), included: false, duplicate: null },
  ]);

  const cleared = await asOwner("patch", `/current/items/${Cola}`).send({ description: null, included: true });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.items[0].description, null);
});

test("staff and guests cannot edit draft items", async () => {
  const place1 = await place();
  const { asBar, asKitchen, asGuest } = place1;
  const draft = await readyDraft(place1, [{ title: "Cola", description: null, priceCents: null, categoryId: null }]);
  for (const as of [asBar, asKitchen, asGuest]) {
    assert.equal((await as("patch", `/current/items/${draft.items[0].id}`).send({ priceCents: 100 })).status, 403);
  }
  assert.equal((await place1.asOwner("get", "/current")).body.items[0].priceCents, null);
});

test("an edit is refused for another restaurant's category, a bad value or an unknown item", async () => {
  const place1 = await place();
  const { drinks, asOwner } = place1;
  const elsewhere = await place();
  const draft = await readyDraft(place1, [{ title: "Cola", description: null, priceCents: 300, categoryId: String(drinks._id) }]);
  const path = `/current/items/${draft.items[0].id}`;

  const foreign = await asOwner("patch", path).send({ categoryId: String(elsewhere.drinks._id) });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.code, "VALIDATION");
  assert.ok(foreign.body.details.fields.categoryId);

  for (const body of [
    { title: "  " },
    { priceCents: -1 },
    { priceCents: 3.5 },
    { priceCents: "300" },
    { categoryId: "not-an-id" },
    { included: "yes" },
  ]) {
    const res = await asOwner("patch", path).send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, "VALIDATION");
  }
  assert.equal((await asOwner("patch", "/current/items/507f1f77bcf86cd799439011").send({ priceCents: 1 })).status, 404);
  assert.equal((await asOwner("patch", "/current/items/nope").send({ priceCents: 1 })).status, 404);
  assert.deepEqual((await asOwner("get", "/current")).body.items, draft.items);
});

test("only a ready draft's items can be edited", async () => {
  const place1 = await place();
  const { restaurant, asOwner } = place1;
  assert.equal((await asOwner("patch", "/current/items/507f1f77bcf86cd799439011").send({ priceCents: 1 })).status, 404);

  claude.hold();
  claude.replyWith({ items: [{ title: "Cola", description: null, priceCents: null, categoryId: null }] });
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  const reading = await asOwner("patch", "/current/items/507f1f77bcf86cd799439011").send({ priceCents: 1 });
  assert.equal(reading.status, 409);
  assert.equal(reading.body.code, "INVALID_TRANSITION");
  claude.release();
  await settled(asOwner);
  assert.equal((await asOwner("delete", "/current")).status, 204);

  claude.failNext();
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  assert.equal((await settled(asOwner)).body.status, "failed");
  assert.equal((await asOwner("patch", "/current/items/507f1f77bcf86cd799439011").send({ priceCents: 1 })).status, 409);
  assert.equal((await asOwner("delete", "/current")).status, 204);

  const draft = await readyDraft(place1, [{ title: "Cola", description: null, priceCents: 300, categoryId: String(place1.drinks._id) }]);
  assert.equal((await asOwner("post", "/current/confirm")).status, 200);
  const confirmed = await asOwner("patch", `/current/items/${draft.items[0].id}`).send({ priceCents: 1 });
  assert.equal(confirmed.status, 404, "a confirmed draft is no longer open");
});

test("an included item without price blocks confirming; leaving it out lets confirm succeed without it", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner, asAdmin } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Tagessuppe", description: null, priceCents: null, categoryId: String(drinks._id) },
    { title: "Wein", description: null, priceCents: 500, categoryId: String(drinks._id) },
  ]);
  const { Tagessuppe, Wein } = itemIds(draft);

  const blocked = await asAdmin("post", "/current/confirm");
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "IMPORT_DRAFT_PRICE_MISSING");
  assert.deepEqual(blocked.body.details.itemIds, [Tagessuppe]);
  assert.equal(await MenuItem.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal((await asOwner("get", "/current")).body.status, "ready");

  assert.equal((await asOwner("patch", `/current/items/${Tagessuppe}`).send({ included: false })).status, 200);
  assert.equal((await asOwner("patch", `/current/items/${Wein}`).send({ included: false })).status, 200);
  const res = await asAdmin("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 1, updated: 0, restored: 0, skipped: 0 });
  assert.deepEqual(await guestMenu(place1), ["Cola"]);
});

test("a price added by the owner lets an admin confirm the item", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner, asAdmin } = place1;
  const draft = await readyDraft(place1, [
    { title: "Tagessuppe", description: null, priceCents: null, categoryId: String(drinks._id) },
  ]);
  assert.equal((await asOwner("patch", `/current/items/${draft.items[0].id}`).send({ priceCents: 600 })).status, 200);
  assert.equal((await asAdmin("get", "/current")).body.items[0].priceCents, 600);
  assert.deepEqual((await asAdmin("post", "/current/confirm")).body, { added: 1, updated: 0, restored: 0, skipped: 0 });
  const [item] = await MenuItem.find({ restaurantId: restaurant._id }).lean();
  assert.equal(item.priceCents, 600);
});

test("a source deletion that fails does not fail the confirm; the sweep deletes it later", async () => {
  const place1 = await place();
  const { drinks, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) },
  ]);
  cloudinaryDown = true;
  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 1, updated: 0, restored: 0, skipped: 0 });
  assert.deepEqual(await guestMenu(place1), ["Cola"]);

  await sweepAt(new Date());
  assert.deepEqual(destroyed, [], "still failing");
  cloudinaryDown = false;
  await sweepAt(new Date());
  assert.deepEqual(destroyed, [publicId(draft.sources[0])]);
  await sweepAt(new Date());
  assert.deepEqual(destroyed, [publicId(draft.sources[0])], "a deleted source is not deleted again");
  assert.deepEqual(await guestMenu(place1), ["Cola"], "the confirm stays");
});

test("a source deletion that fails on discard is retried by the sweep", async () => {
  const { restaurant, asOwner } = await place();
  const sources = [photo(restaurant, "a"), photo(restaurant, "b")];
  assert.equal((await asOwner("post").send({ sources })).status, 202);
  await settled(asOwner);
  cloudinaryDown = true;
  assert.equal((await asOwner("delete", "/current")).status, 204);
  assert.equal((await asOwner("get", "/current")).status, 404);
  cloudinaryDown = false;
  await sweepAt(new Date());
  assert.deepEqual(destroyed.sort(), sources.map(publicId).sort());
});

test("the sweep expires a draft not confirmed within 7 days and deletes its sources", async () => {
  const { restaurant, asOwner } = await place();
  const source = photo(restaurant);
  assert.equal((await asOwner("post").send({ sources: [source] })).status, 202);
  await settled(asOwner);

  // Drafts other tests left open expire too; only this restaurant's count here.
  const ours = () => destroyed.filter((id) => id.includes(String(restaurant._id)));
  await sweepAt(new Date(Date.now() + 6 * DAY));
  assert.equal((await asOwner("get", "/current")).status, 200, "still open after 6 days");
  assert.deepEqual(ours(), []);

  // One sweep expires a batch; the other tests' drafts may need more than one.
  const later = new Date(Date.now() + 7 * DAY + MINUTE);
  while ((await sweepAt(later)).expired > 0);
  assert.deepEqual(ours(), [publicId(source)]);
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant, "new")] })).status, 202);
});

test("the sweep keeps a confirmed draft and the sources of other open drafts", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner } = place1;
  await readyDraft(place1, [{ title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) }]);
  assert.equal((await asOwner("post", "/current/confirm")).status, 200);
  const other = await place();
  assert.equal((await other.asOwner("post").send({ sources: [photo(other.restaurant)] })).status, 202);
  await settled(other.asOwner);
  destroyed = [];

  await sweepAt(new Date(Date.now() + 8 * DAY));
  assert.equal(await ImportDraft.countDocuments({ restaurantId: restaurant._id, status: "confirmed" }), 1);
  assert.deepEqual(destroyed.filter((id) => id.includes(String(restaurant._id))), []);
});

test("a draft left reading past the timeout is read again by the sweep", async () => {
  const { restaurant, asOwner } = await place();
  menuReading.requestReading = () => {}; // the ping to read it got lost
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  claude.replyWith({ items: [{ title: "Pizza", description: null, priceCents: 900, categoryId: null }] });

  await sweepAt(new Date(Date.now() + MINUTE));
  assert.equal(claude.calls.length, 0, "not before the timeout");
  assert.equal((await asOwner("get", "/current")).body.status, "reading");

  await sweepAt(new Date(Date.now() + 11 * MINUTE));
  assert.equal(claude.calls.length, 1);
  const ready = await asOwner("get", "/current");
  assert.equal(ready.body.status, "ready");
  assert.equal(ready.body.items[0].title, "Pizza");
});

// Without the limit the last sweep would hang on a fourth read: the timeout fails it.
test("a draft whose reading keeps getting stuck becomes failed after 3 attempts", { timeout: 10_000 }, async () => {
  const { restaurant, asOwner } = await place();
  claude.hold(); // every reader hangs, as if its server died mid-read
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  const reads = async (count) => {
    while (claude.calls.length < count) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await reads(1);

  const start = Date.now();
  const hanging = [sweepAt(new Date(start + 11 * MINUTE))];
  await reads(2);
  hanging.push(sweepAt(new Date(start + 22 * MINUTE)));
  await reads(3);
  await sweepAt(new Date(start + 33 * MINUTE));
  assert.equal(claude.calls.length, 3, "not read a fourth time");
  assert.equal((await asOwner("get", "/current")).body.status, "failed");

  claude.release();
  await Promise.all(hanging);
  const failed = await asOwner("get", "/current");
  assert.equal(failed.body.status, "failed", "a late reader does not overwrite it");
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant, "again")] })).status, 202);
});

// A draft's proposed categories without their ids, and the ids by name.
const proposals = (draft) => draft.proposedCategories.map(({ id, ...category }) => category);
const proposedIds = (draft) => Object.fromEntries(draft.proposedCategories.map((category) => [category.name, category.id]));

test("a heading that fits no category becomes a proposed category with a suggested Station and VAT Rate", async () => {
  const place1 = await place();
  const { drinks, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id), proposedCategory: null },
    { title: "Aperol Spritz", description: null, priceCents: 750, categoryId: null, proposedCategory: { name: "Cocktails", station: "bar" } },
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: " Desserts ", station: "kitchen" } },
    { title: "Hugo", description: null, priceCents: 700, categoryId: null, proposedCategory: { name: "cocktails", station: "kitchen" } },
    { title: "Weißwein", description: null, priceCents: 500, categoryId: null, proposedCategory: { name: "DRINKS", station: "bar" } },
    { title: "Bowl", description: null, priceCents: 900, categoryId: null, proposedCategory: { name: "Bowls", station: "grill" } },
    { title: "Ohne", description: null, priceCents: 900, categoryId: null, proposedCategory: { name: "   ", station: "bar" } },
  ]);
  assert.deepEqual(proposals(draft), [
    { name: "Cocktails", station: "bar", vatRate: "NORMAL", confirmed: false },
    { name: "Desserts", station: "kitchen", vatRate: "REDUCED_1", confirmed: false },
    { name: "Bowls", station: "kitchen", vatRate: "REDUCED_1", confirmed: false },
  ]);
  for (const category of draft.proposedCategories) assert.match(category.id, /^[a-f0-9]{24}$/);
  const { Cocktails, Desserts, Bowls } = proposedIds(draft);
  assert.deepEqual(
    draft.items.map((item) => [item.title, item.categoryId]),
    [
      ["Cola", String(drinks._id)],
      ["Aperol Spritz", Cocktails],
      ["Tiramisu", Desserts],
      ["Hugo", Cocktails],
      ["Weißwein", String(drinks._id)],
      ["Bowl", Bowls],
      ["Ohne", null],
    ]
  );
  assert.deepEqual((await asOwner("get", "/current")).body.proposedCategories, draft.proposedCategories);

  const [params] = claude.calls.slice(-1);
  const schema = params.output_config.format.schema.properties.items.items;
  assert.ok(schema.required.includes("proposedCategory"), "the reader is asked for a proposed category");
});

test("a proposed category is renamed, given a Station and VAT Rate, and so confirmed", async () => {
  const place1 = await place();
  const { drinks, asOwner, asAdmin } = place1;
  const draft = await readyDraft(place1, [
    { title: "Aperol Spritz", description: null, priceCents: 750, categoryId: null, proposedCategory: { name: "Cocktails", station: "bar" } },
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: "Desserts", station: "kitchen" } },
  ]);
  const { Cocktails, Desserts } = proposedIds(draft);

  const renamed = await asOwner("patch", `/current/categories/${Cocktails}`).send({ name: " Longdrinks ", station: "bar", vatRate: "NORMAL" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual(renamed.body.proposedCategories[0], { id: Cocktails, name: "Longdrinks", station: "bar", vatRate: "NORMAL", confirmed: true });

  const kept = await asAdmin("patch", `/current/categories/${Desserts}`).send({ station: "bar", vatRate: "NORMAL" });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.deepEqual((await asOwner("get", "/current")).body.proposedCategories, [
    { id: Cocktails, name: "Longdrinks", station: "bar", vatRate: "NORMAL", confirmed: true },
    { id: Desserts, name: "Desserts", station: "bar", vatRate: "NORMAL", confirmed: true },
  ]);

  const path = `/current/categories/${Desserts}`;
  for (const body of [{ name: " " }, { name: "x".repeat(41) }, { station: "grill" }, { vatRate: "ZERO" }, { position: 1 }]) {
    const res = await asOwner("patch", path).send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, "VALIDATION");
  }
  for (const name of ["drinks", "LONGDRINKS"]) {
    const taken = await asOwner("patch", path).send({ name });
    assert.equal(taken.status, 409, name);
    assert.equal(taken.body.code, "VALIDATION");
    assert.ok(taken.body.details.fields.name);
  }
  assert.equal((await asOwner("patch", `/current/categories/${drinks._id}`).send({ station: "bar" })).status, 404);
  assert.equal((await asOwner("patch", "/current/categories/nope").send({ station: "bar" })).status, 404);
  for (const as of [place1.asBar, place1.asKitchen, place1.asGuest]) {
    assert.equal((await as("patch", path).send({ station: "kitchen" })).status, 403);
  }
  assert.equal((await asOwner("get", "/current")).body.proposedCategories[1].name, "Desserts");
});

test("an item can be moved into a proposed category, and only a ready draft's categories can be edited", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: "Desserts", station: "kitchen" } },
  ]);
  const { Desserts } = proposedIds(draft);
  const { Cola } = itemIds(draft);
  const moved = await asOwner("patch", `/current/items/${Cola}`).send({ categoryId: Desserts });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.items[0].categoryId, Desserts);

  assert.equal((await asOwner("delete", "/current")).status, 204);
  assert.equal((await asOwner("patch", `/current/categories/${Desserts}`).send({ station: "bar" })).status, 404);
  claude.hold();
  assert.equal((await asOwner("post").send({ sources: [photo(restaurant)] })).status, 202);
  const reading = await asOwner("patch", `/current/categories/${Desserts}`).send({ station: "bar" });
  assert.equal(reading.status, 409);
  assert.equal(reading.body.code, "INVALID_TRANSITION");
  claude.release();
  await settled(asOwner);
});

test("an included item in an unconfirmed proposed category blocks confirming", async () => {
  const place1 = await place();
  const { restaurant, drinks, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Cola", description: null, priceCents: 350, categoryId: String(drinks._id) },
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: "Desserts", station: "kitchen" } },
  ]);
  const { Desserts } = proposedIds(draft);
  const blocked = await asOwner("post", "/current/confirm");
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "IMPORT_DRAFT_CATEGORY_UNCONFIRMED");
  assert.deepEqual(blocked.body.details.categoryIds, [Desserts]);
  assert.equal(await MenuItem.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal(await Category.countDocuments({ restaurantId: restaurant._id }), 2);
  assert.equal((await asOwner("get", "/current")).body.status, "ready");

  // Left out, its proposed category is no longer in use and needs no confirming.
  assert.equal((await asOwner("patch", `/current/items/${itemIds(draft).Tiramisu}`).send({ included: false })).status, 200);
  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await Category.countDocuments({ restaurantId: restaurant._id }), 2, "an unused proposed category is not created");
});

test("confirming creates the used proposed categories after the existing ones, with their items", async () => {
  const place1 = await place();
  const { restaurant, drinks, mains, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Aperol Spritz", description: null, priceCents: 750, categoryId: null, proposedCategory: { name: "Cocktails", station: "bar" } },
    { title: "Bowl", description: null, priceCents: 900, categoryId: null, proposedCategory: { name: "Bowls", station: "kitchen" } },
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: "Desserts", station: "kitchen" } },
    { title: "Schnitzel", description: null, priceCents: 1450, categoryId: String(mains._id) },
  ]);
  const { Cocktails, Desserts } = proposedIds(draft);
  assert.equal((await asOwner("patch", `/current/categories/${Cocktails}`).send({ name: "Longdrinks" })).status, 200);
  assert.equal((await asOwner("patch", `/current/categories/${Desserts}`).send({ station: "bar", vatRate: "NORMAL" })).status, 200);
  assert.equal((await asOwner("patch", `/current/items/${itemIds(draft).Bowl}`).send({ categoryId: String(mains._id) })).status, 200);

  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { added: 4, updated: 0, restored: 0, skipped: 0 });

  const categories = await Category.find({ restaurantId: restaurant._id }).sort({ position: 1 }).lean();
  assert.deepEqual(
    categories.map(({ name, station, vatRate }) => ({ name, station, vatRate })),
    [
      { name: "Drinks", station: "bar", vatRate: "NORMAL" },
      { name: "Mains", station: "kitchen", vatRate: "REDUCED_1" },
      { name: "Longdrinks", station: "bar", vatRate: "NORMAL" },
      { name: "Desserts", station: "bar", vatRate: "NORMAL" },
    ]
  );
  assert.ok(!categories.some((category) => category.name === "Bowls"), "an unused proposed category is not created");
  const byName = Object.fromEntries(categories.map((category) => [category.name, String(category._id)]));
  const items = await MenuItem.find({ restaurantId: restaurant._id }).lean();
  assert.deepEqual(
    Object.fromEntries(items.map((item) => [item.title, String(item.categoryId)])),
    { "Aperol Spritz": byName.Longdrinks, Bowl: String(mains._id), Tiramisu: byName.Desserts, Schnitzel: String(mains._id) }
  );
  assert.ok(byName.Drinks === String(drinks._id));
  assert.deepEqual((await guestMenu(place1)).sort(), ["Aperol Spritz", "Bowl", "Schnitzel", "Tiramisu"]);
});

test("a confirm that fails part-way creates no proposed category", async () => {
  const place1 = await place();
  const { restaurant, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: "Desserts", station: "kitchen" } },
  ]);
  assert.equal((await asOwner("patch", `/current/categories/${proposedIds(draft).Desserts}`).send({})).status, 200);

  const markConfirmed = ImportDraft.findOneAndUpdate;
  ImportDraft.findOneAndUpdate = async () => {
    throw new Error("the database went away");
  };
  let res;
  try {
    res = await asOwner("post", "/current/confirm");
  } finally {
    ImportDraft.findOneAndUpdate = markConfirmed;
  }
  assert.equal(res.status, 500);
  assert.equal(await Category.countDocuments({ restaurantId: restaurant._id }), 2);
  assert.equal(await MenuItem.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal((await asOwner("post", "/current/confirm")).status, 200);
  assert.equal(await Category.countDocuments({ restaurantId: restaurant._id, name: "Desserts" }), 1);
});

test("a proposed category whose name was taken meanwhile is not confirmed", async () => {
  const place1 = await place();
  const { restaurant, asOwner } = place1;
  const draft = await readyDraft(place1, [
    { title: "Tiramisu", description: null, priceCents: 600, categoryId: null, proposedCategory: { name: "Desserts", station: "kitchen" } },
  ]);
  assert.equal((await asOwner("patch", `/current/categories/${proposedIds(draft).Desserts}`).send({})).status, 200);
  await Category.create({ restaurantId: restaurant._id, name: "DESSERTS", station: "kitchen", position: 5 });
  const res = await asOwner("post", "/current/confirm");
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "VALIDATION");
  assert.ok(res.body.details.fields["proposedCategories.0.name"]);
  assert.equal(await MenuItem.countDocuments({ restaurantId: restaurant._id }), 0);
  assert.equal((await asOwner("get", "/current")).body.status, "ready");
});
