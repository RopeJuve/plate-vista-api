process.env.JWT_SECRET = "test-secret-restaurant-settings";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ALLOW_LEGACY_WS_TOKEN = "true";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateToken, hashPassword } from "../../src/shared/auth.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Table from "../../src/modules/tables/table.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Category from "../../src/modules/categories/category.model.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import { connectSocket, startServer } from "../support/orderingServer.js";

const RESTAURANT_DEFAULTS = { type: "restaurant", tablesEnabled: true, pickupEnabled: false, onlinePickupPaused: false };
const IMBISS_DEFAULTS = { type: "imbiss", tablesEnabled: false, pickupEnabled: true, onlinePickupPaused: false };

let live;
let app;
let request;
let port;
let passwordHash;

const connect = (token) => connectSocket(port, token);

const api = (token) => (method, path, body) => {
  const req = request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`);
  return body === undefined ? req : req.send(body);
};

const register = (fields = {}) => {
  const suffix = randomUUID().slice(0, 8);
  return request(app)
    .post("/api/v1/auth/register")
    .send({
      restaurantName: `R${suffix}`,
      slug: `r-${suffix}`,
      employee: `owner-${suffix}`,
      email: `owner-${suffix}@example.com`,
      password: "supersecret1",
      ...fields,
    });
};

const settingsOf = async (token) => {
  const res = await api(token)("get", "/restaurant/settings");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

const staffOf = async (restaurant, position) =>
  generateToken(
    await Employee.create({
      restaurantId: restaurant._id,
      employee: `${position}-${randomUUID().slice(0, 8)}`,
      email: `${position}-${randomUUID().slice(0, 8)}@example.com`,
      password: passwordHash,
      position,
      role: position === "bar" ? "staff" : position,
    })
  );

// A restaurant with two tables and a menu item, and a token for each position.
const place = async (fields = {}) => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}`, ...fields });
  const tables = await Table.create([
    { restaurantId: restaurant._id, tableNumber: 1, capacity: 4 },
    { restaurantId: restaurant._id, tableNumber: 2, capacity: 4 },
  ]);
  const category = await Category.create({
    restaurantId: restaurant._id,
    name: "food",
    station: "kitchen",
    position: 1,
  });
  const item = await MenuItem.create({
    restaurantId: restaurant._id,
    title: "Pizza",
    description: "desc",
    priceCents: 1000,
    image: "x.png",
    categoryId: category._id,
    inStock: true,
  });
  return {
    restaurant,
    tables,
    owner: await staffOf(restaurant, "owner"),
    admin: await staffOf(restaurant, "admin"),
    bar: await staffOf(restaurant, "bar"),
    kitchen: await staffOf(restaurant, "kitchen"),
    scan: (table = tables[0]) => request(app).post(`/api/v1/auth/table/${table.qrCode}`).send({}),
    orderOn: (table) => ({
      clientOrderId: randomUUID(),
      tableId: String(table._id),
      items: [{ productId: String(item._id), quantity: 1 }],
    }),
  };
};

const change = (token, body) => api(token)("patch", "/restaurant/settings", body);

const boardOf = async (token) => (await api(token)("get", "/staff/board")).body;

test.before(async () => {
  live = await startServer([TableSession, Table, Restaurant]);
  ({ app, request, port } = live);
  passwordHash = await hashPassword("supersecret1");
}, { timeout: 180000 });

test.after(() => live?.stop());

test("registering without a type, or as a Restaurant, starts with tables on and pickup off", async () => {
  for (const fields of [{}, { type: "restaurant" }]) {
    const res = await register(fields);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(await settingsOf(res.body.accessToken), RESTAURANT_DEFAULTS);
  }
});

test("registering as an Imbiss starts with pickup on and tables off", async () => {
  const res = await register({ type: "imbiss" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(await settingsOf(res.body.accessToken), IMBISS_DEFAULTS);
});

test("registering with an unknown type is refused", async () => {
  assert.equal((await register({ type: "hotel" })).status, 400);
});

test("a restaurant stored before the fields existed reads as a Restaurant and seats guests as before", async () => {
  const { restaurant, owner, scan } = await place();
  await Restaurant.collection.updateOne(
    { _id: restaurant._id },
    { $unset: { type: 1, tablesEnabled: 1, pickupEnabled: 1, onlinePickupPaused: 1 } }
  );
  assert.deepEqual(await settingsOf(owner), RESTAURANT_DEFAULTS);
  const scanned = await scan();
  assert.equal(scanned.status, 200, JSON.stringify(scanned.body));
  assert.equal(scanned.body.opened, true);
});

test("bar and kitchen read the settings; a guest cannot", async () => {
  const { bar, kitchen, scan } = await place();
  assert.deepEqual(await settingsOf(bar), RESTAURANT_DEFAULTS);
  assert.deepEqual(await settingsOf(kitchen), RESTAURANT_DEFAULTS);
  const guest = (await scan()).body.token;
  assert.equal((await api(guest)("get", "/restaurant/settings")).status, 403);
});

test("owner and admin change the settings, only for their own restaurant", async () => {
  const here = await place();
  const there = await place();

  const byOwner = await change(here.owner, { pickupEnabled: true });
  assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
  assert.deepEqual(byOwner.body, { type: "restaurant", tablesEnabled: true, pickupEnabled: true, onlinePickupPaused: false });

  const byAdmin = await change(here.admin, { tablesEnabled: false });
  assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.body));
  assert.deepEqual(await settingsOf(here.kitchen), {
    type: "restaurant",
    tablesEnabled: false,
    pickupEnabled: true,
    onlinePickupPaused: false,
  });
  assert.deepEqual(await settingsOf(there.owner), RESTAURANT_DEFAULTS);
});

test("bar, kitchen and guests cannot change the settings", async () => {
  const { owner, bar, kitchen, scan } = await place();
  const guest = (await scan()).body.token;
  for (const token of [bar, kitchen, guest]) {
    assert.equal((await change(token, { pickupEnabled: true })).status, 403);
  }
  assert.deepEqual(await settingsOf(owner), RESTAURANT_DEFAULTS);
});

test("owner and admin pause online Pickups, bar and kitchen cannot, and the pause outlasts other changes", async () => {
  const { owner, admin, bar, kitchen } = await place({ pickupEnabled: true });
  for (const token of [bar, kitchen]) {
    assert.equal((await change(token, { onlinePickupPaused: true })).status, 403);
  }
  assert.equal((await change(owner, { onlinePickupPaused: true })).body.onlinePickupPaused, true);
  await change(owner, { pickupEnabled: false });
  await change(owner, { pickupEnabled: true });
  assert.equal((await settingsOf(kitchen)).onlinePickupPaused, true);
  assert.equal((await change(admin, { onlinePickupPaused: false })).body.onlinePickupPaused, false);
});

test("changing the type leaves the switches as they are", async () => {
  const { owner } = await place();
  const res = await change(owner, { type: "imbiss" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await settingsOf(owner), { type: "imbiss", tablesEnabled: true, pickupEnabled: false, onlinePickupPaused: false });
});

test("a value the settings do not know is refused with field errors", async () => {
  const { owner } = await place();
  for (const [field, value] of [["type", "hotel"], ["tablesEnabled", "no"], ["pickupEnabled", null], ["onlinePickupPaused", "yes"]]) {
    const res = await change(owner, { [field]: value });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "VALIDATION");
    assert.ok(res.body.details.fields[field]);
  }
  assert.deepEqual(await settingsOf(owner), RESTAURANT_DEFAULTS);
});

test("switching both off is refused, in one change or one after the other", async () => {
  const { owner } = await place();
  const both = await change(owner, { tablesEnabled: false, pickupEnabled: false });
  assert.equal(both.status, 400);
  assert.equal(both.body.code, "VALIDATION");
  assert.deepEqual(Object.keys(both.body.details.fields).sort(), ["pickupEnabled", "tablesEnabled"]);

  const last = await change(owner, { tablesEnabled: false });
  assert.equal(last.status, 400);
  assert.deepEqual(Object.keys(last.body.details.fields), ["tablesEnabled"]);
  assert.deepEqual(await settingsOf(owner), RESTAURANT_DEFAULTS);
});

test("two changes at once cannot leave both off", async () => {
  const { owner, admin } = await place({ pickupEnabled: true });
  const results = await Promise.all([
    change(owner, { tablesEnabled: false }),
    change(admin, { pickupEnabled: false }),
  ]);
  assert.deepEqual(results.map((res) => res.status).sort(), [200, 400]);
  const { tablesEnabled, pickupEnabled } = await settingsOf(owner);
  assert.notEqual(tablesEnabled, pickupEnabled);
});

test("tables cannot be switched off while a table is open or paying, and can once it is closed", async () => {
  const { owner, scan } = await place({ pickupEnabled: true });
  const { sessionId } = (await scan()).body;

  for (const status of ["open", "paying"]) {
    await TableSession.updateOne({ _id: sessionId }, { $set: { status } }).setOptions({ skipTenant: true });
    const refused = await change(owner, { tablesEnabled: false });
    assert.equal(refused.status, 409, status);
    assert.equal(refused.body.code, "TABLES_IN_USE");
  }
  // The other fields are free to change meanwhile.
  assert.equal((await change(owner, { type: "imbiss", tablesEnabled: true })).status, 200);

  await TableSession.updateOne({ _id: sessionId }, { $set: { status: "open" } }).setOptions({ skipTenant: true });
  assert.equal((await api(owner)("post", `/sessions/${sessionId}/close`, {})).status, 200);
  assert.equal((await change(owner, { tablesEnabled: false })).status, 200);
});

test("with tables off, a scan opens no session and says why", async () => {
  const { owner, bar, scan } = await place({ pickupEnabled: true });
  assert.equal((await change(owner, { tablesEnabled: false })).status, 200);
  const staff = await connect(bar);

  const res = await scan();

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "TABLES_DISABLED");
  assert.equal(res.body.token, undefined);
  const board = await boardOf(owner);
  assert.deepEqual(board.sessions, []);
  assert.ok(board.tables.every((table) => table.status === "vacant"));
  assert.equal(staff.messages.some((message) => message.event === "session.opened"), false);

  assert.equal((await change(owner, { tablesEnabled: true })).status, 200);
  assert.equal((await scan()).status, 200);
});

test("with tables off, staff cannot open a table by ordering on it", async () => {
  const { owner, bar, tables, orderOn } = await place({ pickupEnabled: true });
  assert.equal((await change(owner, { tablesEnabled: false })).status, 200);
  const staff = await connect(bar);

  const ack = await staff.ask("order.create", orderOn(tables[0]));

  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, "TABLES_DISABLED");
  const board = await boardOf(owner);
  assert.deepEqual(board.sessions, []);
  assert.deepEqual(board.orders, []);

  assert.equal((await change(owner, { tablesEnabled: true })).status, 200);
  assert.equal((await staff.ask("order.create", orderOn(tables[0]))).ok, true);
});

test("a table opening while tables are switched off never ends up open with tables off", async () => {
  for (let round = 0; round < 10; round += 1) {
    const { owner, bar, tables, scan, orderOn } = await place({ pickupEnabled: true });
    const staff = await connect(bar);
    const [switched, scanned, ordered] = await Promise.all([
      change(owner, { tablesEnabled: false }),
      scan(tables[0]),
      staff.ask("order.create", orderOn(tables[1])),
    ]);
    const opened = (await boardOf(owner)).sessions.length;
    assert.equal(opened, (scanned.status === 200 ? 1 : 0) + (ordered.ok ? 1 : 0));
    if (switched.status === 200) assert.equal(opened, 0);
    else assert.equal(switched.body.code, "TABLES_IN_USE");
    staff.close();
  }
});

test("guests at many tables scanning at once all get their table", async () => {
  const { restaurant, owner, scan } = await place();
  const more = await Table.create(
    Array.from({ length: 12 }, (_, index) => ({ restaurantId: restaurant._id, tableNumber: 10 + index, capacity: 2 }))
  );
  const results = await Promise.all(more.map((table) => scan(table)));
  assert.deepEqual(results.map((res) => res.status), more.map(() => 200));
  assert.equal((await boardOf(owner)).sessions.length, more.length);
});
