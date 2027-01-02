process.env.JWT_SECRET = "test-secret-closed-table";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import Order from "../../src/modules/ordering/order.model.js";
import Table from "../../src/modules/tables/table.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Category from "../../src/modules/categories/category.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import { connectSocket, startServer } from "../support/orderingServer.js";

// Tables and Opening Hours (GLOSSARY.md): outside them a guest can neither
// open a table nor order at one, and staff carry on.

// A Wednesday in winter: Berlin is one hour ahead of UTC.
const OPEN = "2027-01-13T20:30:00Z";
const LAST_SECOND = "2027-01-13T20:59:59Z";
const CLOSED = "2027-01-13T21:00:00Z";
const HOURS = { wed: [{ open: "11:00", close: "22:00" }], thu: [{ open: "11:00", close: "22:00" }] };
const NEXT = { nextOpensAt: "2027-01-14T10:00:00.000Z" };

let live;
let app;
let request;
let port;

test.before(async () => {
  live = await startServer([TableSession, Order, Table, Restaurant]);
  ({ app, request, port } = live);
}, { timeout: 180000 });

test.after(() => live?.stop());

const at = (t, time) => t.mock.timers.setTime(new Date(time).getTime());

const placeAt = async (t, time, { openingHours = HOURS, ...fields } = {}) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(time) });
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}`, profile: { openingHours }, ...fields });
  const restaurantId = restaurant._id;
  const table = await Table.create({ restaurantId, tableNumber: 1, capacity: 4 });
  const category = await Category.create({ restaurantId, name: "drinks", station: "bar", position: 1 });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: category._id, inStock: true });
  const owner = await Employee.create({
    restaurantId,
    employee: `owner-${suffix}`,
    email: `owner-${suffix}@example.com`,
    password: "x".repeat(60),
    position: "owner",
    role: "owner",
  });
  const items = (quantity = 1) => [{ productId: String(beer._id), quantity }];
  return {
    table,
    items,
    order: (place = {}) => ({ clientOrderId: randomUUID(), items: items(), ...place }),
    scan: (body = {}) => request(app).post(`/api/v1/auth/table/${table.qrCode}`).send(body),
    staff: await connectSocket(port, generateToken(owner)),
    sessions: () => TableSession.countDocuments({ restaurantId }),
  };
};

const seat = async (p) => {
  const scanned = await p.scan();
  assert.equal(scanned.status, 200, JSON.stringify(scanned.body));
  return { ...scanned.body, socket: await connectSocket(port, scanned.body.token) };
};

const accepted = (ack) => {
  assert.equal(ack.ok, true, JSON.stringify(ack));
  return ack.data;
};
const refusedAsClosed = (ack) =>
  assert.deepEqual([ack.ok, ack.error?.code, ack.error?.details], [false, "RESTAURANT_CLOSED", NEXT], JSON.stringify(ack));

test("scanning a free table while closed opens nothing and says when the restaurant opens", async (t) => {
  const p = await placeAt(t, CLOSED);

  const refused = await p.scan();
  assert.deepEqual([refused.status, refused.body.code, refused.body.details], [409, "RESTAURANT_CLOSED", NEXT]);
  assert.equal(await p.sessions(), 0);
  assert.equal((await Table.findById(p.table._id).setOptions({ skipTenant: true })).status, p.table.status);

  at(t, NEXT.nextOpensAt);
  assert.equal((await p.scan()).body.opened, true);
});

test("a table that is already open is joined while closed, with its code or an earlier token", async (t) => {
  const p = await placeAt(t, OPEN);
  const first = await seat(p);

  at(t, CLOSED);
  assert.equal((await p.scan()).body.code, "JOIN_CODE_REQUIRED");
  assert.equal((await p.scan({ joinCode: first.joinCode })).status, 200);
  assert.equal((await p.scan({ guestToken: first.token })).status, 200);
});

test("seated guests can order until closing time, and then neither place nor change an order", async (t) => {
  const p = await placeAt(t, OPEN);
  const { socket } = await seat(p);

  at(t, LAST_SECOND);
  const sent = p.order();
  const { order } = accepted(await socket.ask("order.create", sent));

  at(t, CLOSED);
  refusedAsClosed(await socket.ask("order.create", p.order()));
  refusedAsClosed(await socket.ask("order.update", { orderId: order._id, items: p.items(3) }));

  // Its answer was lost: the guest still learns that it was taken.
  assert.equal(accepted(await socket.ask("order.create", sent)).order._id, order._id);
  accepted(await socket.ask("waiter.call", {}));
  const cancelled = accepted(await socket.ask("order.cancel", { orderId: order._id, reason: "" }));
  assert.equal(cancelled.status ?? cancelled.order?.status, "cancelled", JSON.stringify(cancelled));
});

test("staff place and change a table's orders while closed, and open a free table", async (t) => {
  const p = await placeAt(t, CLOSED);
  const { order } = accepted(await p.staff.ask("order.create", p.order({ tableId: String(p.table._id) })));
  accepted(await p.staff.ask("order.update", { orderId: order._id, items: p.items(2) }));
  assert.equal(await p.sessions(), 1);
});

test("a table that staff closed is refused as closed, not for the hour", async (t) => {
  const p = await placeAt(t, OPEN);
  const { socket, sessionId } = await seat(p);
  at(t, CLOSED);
  await TableSession.updateOne({ _id: sessionId }, { $set: { status: "closed" } }).setOptions({ skipTenant: true });
  assert.equal((await socket.ask("order.create", p.order())).error.code, "SESSION_CLOSED");
});

test("with tables switched off a scan says that, also while closed", async (t) => {
  const p = await placeAt(t, CLOSED, { tablesEnabled: false });
  assert.equal((await p.scan()).body.code, "TABLES_DISABLED");
});

test("a restaurant without Opening Hours takes table orders at any time", async (t) => {
  const p = await placeAt(t, "2027-01-13T02:00:00Z", { openingHours: {} });
  const { socket } = await seat(p);
  accepted(await socket.ask("order.create", p.order()));
});
