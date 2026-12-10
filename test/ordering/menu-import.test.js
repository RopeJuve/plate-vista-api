process.env.JWT_SECRET = "test-secret-menu-import";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoMemoryServer } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateTableToken, generateToken, hashPassword } from "../../src/shared/auth.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Category from "../../src/modules/categories/category.model.js";
import ImportDraft from "../../src/modules/menuImports/importDraft.model.js";
import { setMenuReaderClient } from "../../src/modules/menuImports/menuReader.js";
import { menuReading, readImportDraft } from "../../src/modules/menuImports/menuImport.service.js";
import { setSourceDestroyer } from "../../src/modules/menuImports/menuImport.service.js";
import { createFakeClaude } from "../support/fakeClaude.js";

const CLOUDINARY = {
  CLOUDINARY_CLOUD_NAME: "demo",
  CLOUDINARY_API_KEY: "key",
  CLOUDINARY_API_SECRET: "secret",
};

let mongod;
let app;
let request;
let passwordHash;
let claude;
let destroyed;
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
  mongod = await MongoMemoryServer.create();
  process.env.MONGO_DB_URL = mongod.getUri();
  await connectToDatabase();
  await ImportDraft.syncIndexes();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  passwordHash = await hashPassword("supersecret1");
}, { timeout: 120000 });

test.beforeEach(() => {
  Object.assign(process.env, CLOUDINARY);
  claude = createFakeClaude();
  setMenuReaderClient(claude);
  menuReading.requestReading = readInProcess;
  destroyed = [];
  setSourceDestroyer(async (url) => {
    destroyed.push(url);
  });
});

test.after(async () => {
  setMenuReaderClient(null);
  setSourceDestroyer(null);
  await disconnectDatabase();
  await mongod?.stop();
});

test("owner and admin get an upload signature for the restaurant's imports folder, photos only", async () => {
  const { restaurant, asOwner, asAdmin } = await place();
  for (const as of [asOwner, asAdmin]) {
    const res = await as("post", "/upload-signature");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.folder, `plate-vista/${restaurant._id}/imports`);
    assert.equal(res.body.allowedFormats, "jpg,png,webp");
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
  assert.deepEqual(ready.body.items, [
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
  assert.deepEqual(destroyed, [source.url]);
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
  assert.deepEqual(ready.body.items, [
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
    assert.deepEqual(failed.body.items, []);
  }
  const res = await asOwner("post").send({ sources: [photo(restaurant)] });
  assert.equal(res.status, 202);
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
