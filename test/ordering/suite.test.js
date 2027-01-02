process.env.JWT_SECRET = "test-secret-ordering-suite";
process.env.INTERNAL_SECRET = "internal-secret-value";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { WebSocket } from "ws";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { hashPassword, generateToken, generateTableToken } from "../../src/shared/auth.js";
import { clearCapturedLogs, capturedLogs } from "../../src/shared/logger.js";
import { publish, clearPublished, published } from "../../src/realtime/events.js";
import { roomSize, sessionRoom } from "../../src/realtime/rooms.js";
import { stock } from "../../src/modules/ordering/stock.js";
import {
  cancelOrder,
  changeStatus,
  createOrder,
  executeOrderCommand,
  getOrder,
  getSessionBill,
  updateOrder,
} from "../../src/modules/ordering/order.service.js";
import { closeSession, openOrJoinSessionSafe } from "../../src/modules/ordering/session.service.js";
import { getSalesByMenuItem, getTotalSales } from "../../src/modules/ordering/order.stats.js";
import Order from "../../src/modules/ordering/order.model.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import User from "../../src/modules/staff/user.model.js";
import RefreshToken from "../../src/modules/staff/refreshToken.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import ImportDraft from "../../src/modules/menuImports/importDraft.model.js";
import OnlinePaymentRefund from "../../src/modules/payments/onlinePaymentRefund.model.js";
import Refund from "../../src/modules/payments/refund.model.js";
import CardReader from "../../src/modules/cardReaders/cardReader.model.js";
import { registerRestaurant } from "../../src/modules/staff/staff.service.js";
import { hasCompleteLegalDetails } from "../../src/modules/restaurants/legal.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFakeStripe } from "../support/fakeStripe.js";

let replset;
let app;
let request;
let server;
let sockets;
let port;
let passwordHash;
let sequence = 0;

const waitFor = async (messages, predicate, timeout = 2000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out; messages=${JSON.stringify(messages)}`);
};

const openSocket = (search, { origin } = {}) =>
  new Promise((resolve, reject) => {
    const headers = origin ? { origin } : undefined;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${search}`, { headers });
    const messages = [];
    let closeCode = null;
    const timer = setTimeout(() => reject(new Error("ws open timeout")), 3000);
    ws.on("message", (buf) => messages.push(JSON.parse(buf.toString())));
    ws.on("close", (code) => {
      closeCode = code;
    });
    ws.on("open", () => {
      clearTimeout(timer);
      resolve({ ws, messages, closeCode: () => closeCode });
    });
    ws.on("error", (error) => {
      clearTimeout(timer);
      if (ws.readyState !== WebSocket.OPEN) reject(error);
    });
  });

const connect = (token, { origin, query } = {}) =>
  openSocket([`token=${encodeURIComponent(token)}`, query].filter(Boolean).join("&"), { origin });

const ask = async (client, type, payload) => {
  const requestId = randomUUID();
  client.ws.send(JSON.stringify({ type, requestId, payload }));
  return waitFor(client.messages, (message) => message.type === "ack" && message.requestId === requestId);
};

const waitForClose = async (client, code, timeout = 2000) => {
  const start = Date.now();
  while (client.closeCode() !== code && Date.now() - start < timeout) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return client.closeCode();
};

const staffCtx = (fixture, requestId = randomUUID()) => ({
  restaurantId: fixture.restaurant._id,
  requestId,
  actor: { type: "employee", id: fixture.employee._id, position: fixture.employee.position },
});

const guestCtx = (fixture, session, requestId = randomUUID()) => ({
  restaurantId: fixture.restaurant._id,
  requestId,
  actor: {
    type: "guest",
    id: null,
    sessionId: String(session._id),
    tableId: String(fixture.table._id),
  },
});

const itemsOf = (item, quantity = 1) => [{ productId: String(item._id), quantity }];

// The restaurant's category with this name, created on first use.
let categoryPosition = 0;
const categoryIn = async (restaurantId, name = "food", station = "kitchen") =>
  (await Category.findOne({ restaurantId, name })) ||
  Category.create({ restaurantId, name, station, position: (categoryPosition += 1) });

const fixture = async () => {
  sequence += 1;
  const suffix = `${sequence}-${randomUUID().slice(0, 8)}`;
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}` });
  const employee = await Employee.create({
    restaurantId: restaurant._id,
    employee: `emp-${suffix}`,
    email: `e-${suffix}@example.com`,
    password: passwordHash,
    position: "admin",
    role: "admin",
  });
  const table = await Table.create({
    restaurantId: restaurant._id,
    tableNumber: 1,
    capacity: 4,
  });
  const item = await MenuItem.create({
    restaurantId: restaurant._id,
    title: "Pizza",
    description: "desc",
    priceCents: 1000,
    image: "x.png",
    categoryId: (await categoryIn(restaurant._id, "food", "kitchen"))._id,
    inStock: true,
  });
  return { restaurant, employee, table, item, token: generateToken(employee) };
};

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  passwordHash = await hashPassword("supersecret1");
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  sockets = attachWebSocket(server);
}, { timeout: 180000 });

test.after(async () => {
  for (const client of sockets?.clients || []) client.terminate();
  if (sockets) await new Promise((resolve) => sockets.close(() => resolve()));
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  await disconnectDatabase();
  await replset?.stop();
});

test("cached mongoose connection is reused", async () => {
  const first = await connectToDatabase();
  const second = await connectToDatabase();
  assert.equal(first, second);
  assert.equal(mongoose.connections.filter((connection) => connection.readyState === 1).length, 1);
});

test("health reports mongo and internal emit requires the secret", async () => {
  const health = await request(app).get("/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  const missing = await request(app).post("/internal/emit").send({});
  assert.equal(missing.status, 401);
  const wrong = await request(app)
    .post("/internal/emit")
    .set("x-internal-secret", "not-the-secret")
    .send({});
  assert.equal(wrong.status, 401);
});

test("two restaurants can each have Table 1 and a menu item named Pizza", async () => {
  const a = await fixture();
  const b = await fixture();
  assert.equal(a.table.tableNumber, 1);
  assert.equal(b.table.tableNumber, 1);
  assert.equal(a.item.title, "Pizza");
  assert.equal(b.item.title, "Pizza");
  assert.notEqual(String(a.restaurant._id), String(b.restaurant._id));
});

test("a query without restaurantId throws", async () => {
  await assert.rejects(() => MenuItem.find({}).exec(), /restaurantId/);
  await assert.doesNotReject(() => MenuItem.find({}).setOptions({ skipTenant: true }).exec());
});

test("REST order writes are rejected and the service path is idempotent", async () => {
  const place = await fixture();
  const denied = await request(app)
    .post("/api/v1/orders")
    .set("Authorization", `Bearer ${place.token}`)
    .send({ clientOrderId: randomUUID(), items: itemsOf(place.item) });
  assert.equal(denied.status, 405);

  const payload = {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: itemsOf(place.item),
  };
  const ctx = staffCtx(place);
  const viaService = await createOrder(ctx, payload);
  const viaCommand = await executeOrderCommand(ctx, { type: "order.create", payload });
  assert.equal(viaCommand.replayed, true);
  assert.equal(viaService.order._id, viaCommand.order._id);
  assert.equal(viaService.order.totalCents, viaCommand.order.totalCents);
  assert.equal(await Order.countDocuments({ restaurantId: place.restaurant._id, clientOrderId: payload.clientOrderId }), 1);
});

test("sending the same create three times yields one order", async () => {
  const place = await fixture();
  const clientOrderId = randomUUID();
  const payload = { clientOrderId, tableId: String(place.table._id), items: itemsOf(place.item, 2) };
  const results = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    results.push(await createOrder(staffCtx(place), payload));
  }
  assert.equal(results[1].replayed, true);
  assert.equal(results[2].replayed, true);
  assert.equal(results[0].order._id, results[1].order._id);
  assert.equal(results[0].order._id, results[2].order._id);
  assert.equal(await Order.countDocuments({ restaurantId: place.restaurant._id, clientOrderId }), 1);
});

test("two concurrent first orders on the same table share one session", async () => {
  const place = await fixture();
  clearPublished();
  const [first, second] = await Promise.all([
    createOrder(staffCtx(place), {
      clientOrderId: randomUUID(),
      tableId: String(place.table._id),
      items: itemsOf(place.item),
    }),
    createOrder(staffCtx(place), {
      clientOrderId: randomUUID(),
      tableId: String(place.table._id),
      items: itemsOf(place.item),
    }),
  ]);
  assert.equal(first.order.sessionId, second.order.sessionId);
  const open = await TableSession.find({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    status: "open",
  });
  assert.equal(open.length, 1);
  assert.equal(published.filter((entry) => entry.message?.event === "session.opened").length, 1);
});

test("a forced error after insert leaves no order and no numSold change", async () => {
  const place = await fixture();
  stock.afterSave = async () => {
    throw new Error("forced");
  };
  try {
    await assert.rejects(() =>
      createOrder(staffCtx(place), {
        clientOrderId: randomUUID(),
        tableId: String(place.table._id),
        items: itemsOf(place.item),
      })
    );
  } finally {
    stock.afterSave = null;
  }
  assert.equal(await Order.countDocuments({ restaurantId: place.restaurant._id }), 0);
  const fresh = await MenuItem.findOne({ _id: place.item._id, restaurantId: place.restaurant._id });
  assert.equal(fresh.numSold, 0);
});

test("creating an order with 10 items performs 1 menu query", async () => {
  const place = await fixture();
  const extras = [];
  for (let index = 0; index < 9; index += 1) {
    extras.push(
      await MenuItem.create({
        restaurantId: place.restaurant._id,
        title: `Dish ${index}`,
        description: "desc",
        priceCents: 300,
        image: "x.png",
        categoryId: (await categoryIn(place.restaurant._id))._id,
        inStock: true,
      })
    );
  }
  let finds = 0;
  mongoose.set("debug", (collection, method) => {
    if (collection === "menuitems" && method === "find") finds += 1;
  });
  try {
    await createOrder(staffCtx(place), {
      clientOrderId: randomUUID(),
      tableId: String(place.table._id),
      items: [place.item, ...extras].map((item) => ({ productId: String(item._id), quantity: 1 })),
    });
  } finally {
    mongoose.set("debug", false);
  }
  assert.equal(finds, 1);
});

test("menu price edits and deletes do not change an existing bill", async () => {
  const place = await fixture();
  const created = await createOrder(staffCtx(place), {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: itemsOf(place.item),
  });
  await MenuItem.updateOne(
    { _id: place.item._id, restaurantId: place.restaurant._id },
    { priceCents: 9900 }
  );
  const afterPrice = await getOrder(place.restaurant._id, created.order._id);
  assert.equal(afterPrice.items[0].unitPriceCents, 1000);
  assert.equal(afterPrice.items[0].title, "Pizza");

  await MenuItem.updateOne(
    { _id: place.item._id, restaurantId: place.restaurant._id },
    { archived: true, inStock: false }
  );
  const afterDelete = await getOrder(place.restaurant._id, created.order._id);
  assert.equal(afterDelete.items[0].title, "Pizza");
  assert.equal(afterDelete.totalCents, 1000);
});

test("create then cancel leaves numSold unchanged and drops the sale from stats", async () => {
  const place = await fixture();
  const created = await createOrder(staffCtx(place), {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: itemsOf(place.item, 3),
  });
  const sold = await MenuItem.findOne({ _id: place.item._id, restaurantId: place.restaurant._id });
  assert.equal(sold.numSold, 3);
  const cancelled = await cancelOrder(staffCtx(place), { orderId: created.order._id, reason: "mistake" });
  assert.equal(cancelled.order.rev, 2);
  assert.equal(cancelled.order.status, "cancelled");
  const after = await MenuItem.findOne({ _id: place.item._id, restaurantId: place.restaurant._id });
  assert.equal(after.numSold, 0);
  const sales = await getTotalSales(place.restaurant._id, {});
  assert.equal(sales.totalCents, 0);
});

test("session bill is the sum of rounds and a processing order cannot be edited", async () => {
  const place = await fixture();
  const first = await createOrder(staffCtx(place), {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: itemsOf(place.item, 1),
  });
  const second = await createOrder(staffCtx(place), {
    clientOrderId: randomUUID(),
    sessionId: first.order.sessionId,
    items: itemsOf(place.item, 2),
  });
  const bill = await getSessionBill(staffCtx(place), first.order.sessionId);
  assert.equal(bill.orders.length, 2);
  assert.equal(bill.totalCents, first.order.totalCents + second.order.totalCents);

  assert.equal(first.order.rev, 1);
  const accepted = await changeStatus(staffCtx(place), { orderId: first.order._id, status: "accepted" });
  assert.equal(accepted.order.rev, 2);
  const preparing = await changeStatus(staffCtx(place), { orderId: first.order._id, status: "preparing" });
  assert.equal(preparing.order.rev, 3);
  await assert.rejects(
    () => updateOrder(staffCtx(place), { orderId: first.order._id, items: itemsOf(place.item, 1) }),
    (error) => error.code === "INVALID_TRANSITION" && error.details.from === "preparing"
  );
  const stored = await Order.findOne({ _id: first.order._id, restaurantId: place.restaurant._id });
  assert.deepEqual(
    stored.statusHistory.map((entry) => entry.status),
    ["pending", "accepted", "preparing"]
  );
});

test("closing a session vacates the table and rejects the old guest token", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const token = generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId: session._id,
  });
  const guest = await connect(token);
  const staff = await connect(place.token);
  await closeSession(staffCtx(place), session._id);
  const table = await Table.findOne({ _id: place.table._id, restaurantId: place.restaurant._id });
  assert.equal(table.status, "vacant");

  const closed = await waitFor(guest.messages, (message) => message.event === "session.closed");
  assert.equal(closed.data.sessionId, String(session._id));
  assert.equal(await waitForClose(guest, 4004), 4004);
  assert.equal(staff.ws.readyState, WebSocket.OPEN);
  assert.equal(staff.closeCode(), null);

  const late = await connect(token);
  assert.equal(await waitForClose(late, 4004), 4004);

  const again = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  assert.notEqual(String(again._id), String(session._id));
  const bill = await getSessionBill(staffCtx(place), again._id);
  assert.equal(bill.orders.length, 0);
  staff.ws.close();
});

test("an order racing a session close is rejected instead of landing in the closed session", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  let fired = false;
  // The waiter closes the table after the order is written but before its
  // transaction commits.
  stock.afterSave = async () => {
    if (fired) return;
    fired = true;
    await closeSession(staffCtx(place), session._id);
  };
  try {
    await assert.rejects(
      () =>
        createOrder(guestCtx(place, session), {
          clientOrderId: randomUUID(),
          items: itemsOf(place.item, 1),
        }),
      (error) => error.code === "SESSION_CLOSED"
    );
  } finally {
    stock.afterSave = null;
  }
  assert.equal(
    await Order.countDocuments({ restaurantId: place.restaurant._id, sessionId: session._id }),
    0
  );
});

test("a socket opened with a ws ticket outlives the ticket's expiry", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const ticket = jwt.sign(
    {
      role: "guest",
      restaurantId: String(place.restaurant._id),
      tableId: String(place.table._id),
      sessionId: String(session._id),
      purpose: "ws",
    },
    process.env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: 1 }
  );
  const guest = await openSocket(`ticket=${encodeURIComponent(ticket)}`);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const ack = await ask(guest, "order.create", {
    clientOrderId: randomUUID(),
    items: itemsOf(place.item, 1),
  });
  assert.equal(ack.ok, true);
  assert.equal(guest.closeCode(), null);
  guest.ws.close();
});

test("a closed session's bill stays readable by staff and its own guest and shows on the board", async () => {
  const place = await fixture();
  const placed = await createOrder(staffCtx(place), {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: itemsOf(place.item, 2),
  });
  const sessionId = placed.order.sessionId;
  // The bill is unpaid, so the admin closes it with a reason.
  await closeSession(staffCtx(place), sessionId, { unpaidReason: "Left without paying" });

  const staffBill = await request(app)
    .get(`/api/v1/sessions/${sessionId}/bill`)
    .set("Authorization", `Bearer ${place.token}`);
  assert.equal(staffBill.status, 200);
  assert.equal(staffBill.body.session.status, "closed");
  assert.equal(staffBill.body.orders.length, 1);
  assert.equal(staffBill.body.totalCents, placed.order.totalCents);

  const ownGuest = generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId,
  });
  const guestBill = await request(app)
    .get(`/api/v1/sessions/${sessionId}/bill`)
    .set("Authorization", `Bearer ${ownGuest}`);
  assert.equal(guestBill.status, 200);
  assert.equal(guestBill.body.totalCents, placed.order.totalCents);

  const next = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const otherGuest = generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId: next._id,
  });
  const peek = await request(app)
    .get(`/api/v1/sessions/${sessionId}/bill`)
    .set("Authorization", `Bearer ${otherGuest}`);
  assert.equal(peek.status, 404);

  const board = await request(app)
    .get("/api/v1/staff/board")
    .set("Authorization", `Bearer ${place.token}`);
  const closedRow = board.body.recentlyClosed.find((row) => row._id === sessionId);
  assert.equal(closedRow.totalCents, placed.order.totalCents);
  assert.equal(closedRow.tableNumber, 1);
  assert.equal(board.body.sessions.some((row) => row._id === sessionId), false);
});

test("staff log in with their restaurant's slug, so two restaurants can each have a Rope", async () => {
  await Employee.init();
  const a = await fixture();
  const b = await fixture();
  const hireRope = (place) =>
    Employee.create({
      restaurantId: place.restaurant._id,
      employee: "Rope",
      password: passwordHash,
      position: "bar",
      role: "staff",
    });
  await hireRope(a);
  await hireRope(b);
  const login = (body) => request(app).post("/api/v1/auth/employee/login").send(body);
  const tenantOf = (response) => jwt.decode(response.body.accessToken).restaurantId;

  const intoA = await login({ restaurant: a.restaurant.slug, employee: "rope", password: "supersecret1" });
  assert.equal(intoA.status, 200);
  assert.equal(intoA.body.position, "bar");
  assert.equal(intoA.body.restaurant.slug, a.restaurant.slug);
  assert.equal(tenantOf(intoA), String(a.restaurant._id));
  const intoB = await login({ restaurant: b.restaurant.slug, employee: "Rope", password: "supersecret1" });
  assert.equal(intoB.status, 200);
  assert.equal(tenantOf(intoB), String(b.restaurant._id));

  const noSlug = await login({ employee: "Rope", password: "supersecret1" });
  assert.equal(noSlug.status, 400);

  // One message for every failure, so the response does not reveal which
  // restaurants or names exist.
  const failures = await Promise.all([
    login({ restaurant: "no-such-place", employee: "Rope", password: "supersecret1" }),
    login({ restaurant: a.restaurant.slug, employee: "Rope", password: "wrong-password" }),
    login({ restaurant: a.restaurant.slug, employee: "Nobody", password: "supersecret1" }),
  ]);
  failures.forEach((failure) => {
    assert.equal(failure.status, 401);
    assert.equal(failure.body.message, "Invalid credentials");
  });
});

test("a restaurant cannot hire two employees with the same name, ignoring case; email is optional", async () => {
  await Employee.init();
  const place = await fixture();
  const hire = (body) =>
    request(app)
      .post("/api/v1/employee")
      .set("Authorization", `Bearer ${place.token}`)
      .send({ password: "supersecret1", position: "bar", ...body });

  const first = await hire({ employee: "Marta" });
  assert.equal(first.status, 201);
  assert.equal(first.body.email, undefined);
  const again = await hire({ employee: "MARTA" });
  assert.equal(again.status, 409);
  assert.equal(again.body.message, "An employee with this name already exists");

  // Email is contact info only, so colleagues may share one.
  const shared = await Promise.all([
    hire({ employee: "Jonas", email: "team@example.com" }),
    hire({ employee: "Lena", email: "team@example.com" }),
  ]);
  shared.forEach((response) => assert.equal(response.status, 201));

  const other = await fixture();
  const elsewhere = await request(app)
    .post("/api/v1/employee")
    .set("Authorization", `Bearer ${other.token}`)
    .send({ employee: "Marta", password: "supersecret1", position: "bar" });
  assert.equal(elsewhere.status, 201);
});

test("owners log in with their email; other staff cannot use the owner login", async () => {
  await Employee.init();
  const suffix = randomUUID().slice(0, 8);
  const register = (slug) =>
    request(app)
      .post("/api/v1/auth/register")
      .send({
        restaurantName: `Owner ${suffix}`,
        slug,
        employee: "Owner Name",
        email: `owner-${suffix}@example.com`,
        password: "supersecret1",
      });
  const registered = await register(`owner-${suffix}`);
  assert.equal(registered.status, 201);

  const login = (body) => request(app).post("/api/v1/auth/owner/login").send(body);
  const owner = await login({ email: `OWNER-${suffix}@example.com`, password: "supersecret1" });
  assert.equal(owner.status, 200);
  assert.equal(owner.body.position, "owner");
  assert.equal(owner.body.restaurant.slug, `owner-${suffix}`);
  assert.equal(jwt.decode(owner.body.accessToken).restaurantId, registered.body.restaurant.id);

  const place = await fixture();
  const admin = await login({ email: place.employee.email, password: "supersecret1" });
  assert.equal(admin.status, 401);
  assert.equal(admin.body.message, "Invalid credentials");

  const sameEmail = await register(`owner-${suffix}-2`);
  assert.equal(sameEmail.status, 409);
});

test("refresh tokens rotate, detect reuse, and stop working after logout", async () => {
  const place = await fixture();
  const login = await request(app)
    .post("/api/v1/auth/employee/login")
    .send({ restaurant: place.restaurant.slug, employee: place.employee.employee, password: "supersecret1" });
  assert.equal(login.status, 200);
  assert.equal(typeof login.body.accessToken, "string");
  assert.equal(typeof login.body.refreshToken, "string");
  assert.equal(login.body.expiresIn, 3600);
  assert.equal(login.headers.authorization, `Bearer ${login.body.accessToken}`);

  const refreshed = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: login.body.refreshToken });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.body.refreshToken, login.body.refreshToken);
  const who = await request(app)
    .get("/api/v1/auth/user")
    .set("Authorization", `Bearer ${refreshed.body.accessToken}`);
  assert.equal(who.body.user.restaurantId, String(place.restaurant._id));

  // Replaying the rotated token is treated as theft and kills the family.
  const replay = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: login.body.refreshToken });
  assert.equal(replay.status, 401);
  const afterReplay = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: refreshed.body.refreshToken });
  assert.equal(afterReplay.status, 401);

  const second = await request(app)
    .post("/api/v1/auth/employee/login")
    .send({ restaurant: place.restaurant.slug, employee: place.employee.employee, password: "supersecret1" });
  const logout = await request(app)
    .post("/api/v1/auth/logout")
    .send({ refreshToken: second.body.refreshToken });
  assert.equal(logout.status, 204);
  const afterLogout = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: second.body.refreshToken });
  assert.equal(afterLogout.status, 401);

  const third = await request(app)
    .post("/api/v1/auth/employee/login")
    .send({ restaurant: place.restaurant.slug, employee: place.employee.employee, password: "supersecret1" });
  await Employee.deleteOne({ _id: place.employee._id, restaurantId: place.restaurant._id });
  const deleted = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: third.body.refreshToken });
  assert.equal(deleted.status, 401);

  const garbage = await request(app).post("/api/v1/auth/refresh").send({});
  assert.equal(garbage.status, 400);
});

test("changing a password revokes the account's refresh-token families", async () => {
  const place = await fixture();
  const staffLogin = () =>
    request(app)
      .post("/api/v1/auth/employee/login")
      .send({ restaurant: place.restaurant.slug, employee: place.employee.employee, password: "supersecret1" });
  const phone = await staffLogin();
  const tablet = await staffLogin();
  const rotated = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: tablet.body.refreshToken });
  assert.equal(rotated.status, 200);

  // A change that leaves the password alone keeps everyone logged in.
  const renamed = await request(app)
    .put(`/api/v1/employee/${place.employee._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ employee: `${place.employee.employee}-x` });
  assert.equal(renamed.status, 200);
  const stillIn = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: phone.body.refreshToken });
  assert.equal(stillIn.status, 200);

  const changed = await request(app)
    .put(`/api/v1/employee/${place.employee._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ password: "brandnewpass1" });
  assert.equal(changed.status, 200);
  for (const refreshToken of [stillIn.body.refreshToken, rotated.body.refreshToken]) {
    const refused = await request(app).post("/api/v1/auth/refresh").send({ refreshToken });
    assert.equal(refused.status, 401);
  }

  // Customer accounts too.
  const tag = randomUUID().slice(0, 8);
  const created = await request(app)
    .post("/api/v1/users")
    .send({ username: `guest${tag}`, email: `guest-${tag}@example.com`, password: "supersecret1" });
  assert.equal(created.status, 201);
  const userLogin = await request(app)
    .post("/api/v1/auth/login")
    .send({ username: `guest${tag}`, password: "supersecret1" });
  assert.equal(userLogin.status, 200);
  const userChanged = await request(app)
    .put(`/api/v1/users/${created.body._id}`)
    .set("Authorization", `Bearer ${userLogin.body.accessToken}`)
    .send({ password: "brandnewpass1" });
  assert.equal(userChanged.status, 200);
  const userRefused = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: userLogin.body.refreshToken });
  assert.equal(userRefused.status, 401);
});

test("revoking a family also stops a rotation that is in flight", async () => {
  const place = await fixture();
  const login = await request(app)
    .post("/api/v1/auth/employee/login")
    .send({ restaurant: place.restaurant.slug, employee: place.employee.employee, password: "supersecret1" });
  assert.equal(login.status, 200);

  // The logout lands after the refresh has used the old token but before it
  // has stored the new one.
  const create = RefreshToken.create.bind(RefreshToken);
  const racing = mock.method(RefreshToken, "create", async (...args) => {
    racing.mock.restore();
    const logout = await request(app)
      .post("/api/v1/auth/logout")
      .send({ refreshToken: login.body.refreshToken });
    assert.equal(logout.status, 204);
    return create(...args);
  });
  const refreshed = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: login.body.refreshToken });
  racing.mock.restore();
  assert.equal(racing.mock.callCount(), 1);
  assert.equal(refreshed.status, 401);
});

test("a refresh-token family ends 90 days after login however often it rotates", async (t) => {
  const place = await fixture();
  const day = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const login = await request(app)
    .post("/api/v1/auth/employee/login")
    .send({ restaurant: place.restaurant.slug, employee: place.employee.employee, password: "supersecret1" });
  assert.equal(login.status, 200);

  let { refreshToken } = login.body;
  for (let elapsed = 29; elapsed <= 87; elapsed += 29) {
    t.mock.timers.tick(29 * day);
    const refreshed = await request(app).post("/api/v1/auth/refresh").send({ refreshToken });
    assert.equal(refreshed.status, 200, `refresh on day ${elapsed}`);
    ({ refreshToken } = refreshed.body);
  }

  // Day 91: the newest token is only four days old, but its login is too old.
  t.mock.timers.tick(4 * day);
  const tooOld = await request(app).post("/api/v1/auth/refresh").send({ refreshToken });
  assert.equal(tooOld.status, 401);
});

test("employees can only manage staff ranked below them", async () => {
  const place = await fixture();
  const hire = (position, name) =>
    Employee.create({
      restaurantId: place.restaurant._id,
      employee: `${name}-${randomUUID().slice(0, 8)}`,
      email: `${name}-${randomUUID().slice(0, 8)}@example.com`,
      password: passwordHash,
      position,
      role: position,
    });
  const owner = await hire("owner", "own");
  const otherAdmin = await hire("admin", "adm");
  const waiter = await hire("waiter", "wai");
  const asAdmin = (method, url) =>
    request(app)[method](url).set("Authorization", `Bearer ${place.token}`);
  const asOwner = (method, url) =>
    request(app)[method](url).set("Authorization", `Bearer ${generateToken(owner)}`);

  const ownerPassword = await asAdmin("put", `/api/v1/employee/${owner._id}`).send({
    password: "takenover123",
  });
  assert.equal(ownerPassword.status, 403);
  assert.equal((await asAdmin("delete", `/api/v1/employee/${owner._id}`)).status, 403);
  assert.equal(
    (await asAdmin("put", `/api/v1/employee/${otherAdmin._id}`).send({ password: "x".repeat(10) }))
      .status,
    403
  );
  const promote = await asAdmin("put", `/api/v1/employee/${waiter._id}`).send({ position: "owner" });
  assert.equal(promote.status, 403);
  const selfPromote = await asAdmin("put", `/api/v1/employee/${place.employee._id}`).send({
    position: "owner",
  });
  assert.equal(selfPromote.status, 403);
  const hireOwner = await asAdmin("post", "/api/v1/employee").send({
    employee: `newowner${randomUUID().slice(0, 6)}`,
    email: `no-${randomUUID().slice(0, 8)}@example.com`,
    password: "password123",
    position: "owner",
  });
  assert.equal(hireOwner.status, 403);
  assert.equal((await asAdmin("delete", `/api/v1/employee/${place.employee._id}`)).status, 403);

  const renameSelf = await asAdmin("put", `/api/v1/employee/${place.employee._id}`).send({
    email: `me-${randomUUID().slice(0, 8)}@example.com`,
  });
  assert.equal(renameSelf.status, 200);
  const demoteWaiter = await asAdmin("put", `/api/v1/employee/${waiter._id}`).send({
    position: "kitchen",
  });
  assert.equal(demoteWaiter.status, 200);
  assert.equal(demoteWaiter.body.role, "kitchen");
  assert.equal((await asOwner("delete", `/api/v1/employee/${otherAdmin._id}`)).status, 200);
  assert.equal((await asOwner("delete", `/api/v1/employee/${owner._id}`)).status, 403);
  const stored = await Employee.findOne({ _id: owner._id, restaurantId: place.restaurant._id }).select(
    "+password"
  );
  assert.ok(stored);
  assert.equal(stored.password, passwordHash);
});

test("an open table needs its join code; the first guest and a returning guest do not", async () => {
  const place = await fixture();
  const scan = (body = {}, authorization) => {
    const req = request(app).post(`/api/v1/auth/table/${place.table.qrCode}`);
    if (authorization) req.set("Authorization", authorization);
    return req.send(body);
  };
  const first = await scan();
  assert.equal(first.status, 200);
  assert.equal(first.body.opened, true);
  assert.match(first.body.joinCode, /^[A-HJ-NP-Z2-9]{4}$/);

  const noCode = await scan();
  assert.equal(noCode.status, 403);
  assert.equal(noCode.body.code, "JOIN_CODE_REQUIRED");
  const wrongCode = first.body.joinCode === "AAAA" ? "BBBB" : "AAAA";
  const wrong = await scan({ joinCode: wrongCode });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, "JOIN_CODE_INVALID");

  const friend = await scan({ joinCode: first.body.joinCode.toLowerCase() });
  assert.equal(friend.status, 200);
  assert.equal(friend.body.opened, false);
  assert.equal(String(friend.body.sessionId), String(first.body.sessionId));

  const back = await scan({ guestToken: first.body.token });
  assert.equal(back.status, 200);
  assert.equal(String(back.body.sessionId), String(first.body.sessionId));

  const board = await request(app)
    .get("/api/v1/staff/board")
    .set("Authorization", `Bearer ${place.token}`);
  const row = board.body.sessions.find((session) => session._id === String(first.body.sessionId));
  assert.equal(row.joinCode, first.body.joinCode);

  // After the table is closed the old guest token opens a fresh session.
  await closeSession(staffCtx(place), first.body.sessionId);
  const nextMeal = await scan({ guestToken: first.body.token });
  assert.equal(nextMeal.status, 200);
  assert.equal(nextMeal.body.opened, true);
  assert.notEqual(String(nextMeal.body.sessionId), String(first.body.sessionId));
});

test("a ws ticket cannot mint another ws ticket, so it cannot outlive the token it came from", async () => {
  const place = await fixture();
  const mint = (token) => request(app).post("/api/v1/ws-ticket").set("Authorization", `Bearer ${token}`);
  const first = await mint(place.token);
  assert.equal(first.status, 200);
  const again = await mint(first.body.ticket);
  assert.equal(again.status, 401);
});

test("a realtime ticket is not a guest token: it does not let a scan skip the join code", async () => {
  const place = await fixture();
  const scan = (body = {}) => request(app).post(`/api/v1/auth/table/${place.table.qrCode}`).send(body);
  const first = await scan();
  assert.equal(first.body.opened, true);

  const minted = await request(app)
    .post("/api/v1/ws-ticket")
    .set("Authorization", `Bearer ${first.body.token}`);
  assert.equal(minted.status, 200);

  const withTicket = await scan({ guestToken: minted.body.ticket });
  assert.equal(withTicket.status, 403);
  assert.equal(withTicket.body.code, "JOIN_CODE_REQUIRED");
});

test("a guest's scan that opens a table tells staff screens already open, once", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  const scan = (body = {}) => request(app).post(`/api/v1/auth/table/${place.table.qrCode}`).send(body);

  const first = await scan();
  assert.equal(first.body.opened, true);
  const opened = await waitFor(staff.messages, (m) => m.type === "event" && m.event === "session.opened");
  assert.equal(opened.data.session._id, String(first.body.sessionId));
  assert.equal(opened.data.session.tableNumber, 1);
  assert.equal(opened.data.session.status, "open");
  assert.equal(opened.data.session.joinCode, first.body.joinCode);

  // A friend joining, or the first order, opens nothing new.
  await scan({ joinCode: first.body.joinCode });
  const guest = await connect(first.body.token);
  await ask(guest, "order.create", { clientOrderId: randomUUID(), items: itemsOf(place.item) });
  await waitFor(staff.messages, (m) => m.type === "event" && m.event === "order.created");
  assert.equal(staff.messages.filter((m) => m.event === "session.opened").length, 1);
  staff.ws.close();
  guest.ws.close();
});

test("the board lists free tables and status follows the open session", async () => {
  const place = await fixture();
  const free = await Table.create({ restaurantId: place.restaurant._id, tableNumber: 2, capacity: 2 });
  // A stale "occupied" left behind with no open session.
  const stale = await Table.create({
    restaurantId: place.restaurant._id,
    tableNumber: 3,
    capacity: 2,
    status: "occupied",
  });
  const opened = await request(app).post(`/api/v1/auth/table/${place.table.qrCode}`).send({});
  assert.equal(opened.status, 200);

  const asStaff = (path) => request(app).get(path).set("Authorization", `Bearer ${place.token}`);
  const statusOf = (rows, id) => rows.find((row) => String(row._id) === String(id))?.status;

  const board = await asStaff("/api/v1/staff/board");
  assert.equal(board.body.tables.length, 3);
  assert.equal(statusOf(board.body.tables, place.table._id), "occupied");
  assert.equal(statusOf(board.body.tables, free._id), "vacant");
  assert.equal(statusOf(board.body.tables, stale._id), "vacant");

  await closeSession(staffCtx(place), opened.body.sessionId);
  const tables = await asStaff("/api/v1/table");
  assert.equal(statusOf(tables.body, place.table._id), "vacant");
  assert.equal(statusOf(tables.body, stale._id), "vacant");
});

test("wrong join codes are rate limited per table", async () => {
  const place = await fixture();
  await request(app).post(`/api/v1/auth/table/${place.table.qrCode}`).send({});
  let last;
  for (let attempt = 0; attempt < 11; attempt += 1) {
    last = await request(app)
      .post(`/api/v1/auth/table/${place.table.qrCode}`)
      .send({ joinCode: "ZZZZZZ" });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.code, "RATE_LIMITED");
  const other = await fixture();
  const elsewhere = await request(app).post(`/api/v1/auth/table/${other.table.qrCode}`).send({});
  assert.equal(elsewhere.status, 200);
});

test("ALLOW_LEGACY_WS_TOKEN=false rejects ?token= but keeps tickets working", async () => {
  const place = await fixture();
  process.env.ALLOW_LEGACY_WS_TOKEN = "false";
  try {
    const legacy = await connect(place.token);
    assert.equal(await waitForClose(legacy, 4003), 4003);
    const ticket = await request(app)
      .post("/api/v1/ws-ticket")
      .set("Authorization", `Bearer ${place.token}`);
    const current = await openSocket(`ticket=${encodeURIComponent(ticket.body.ticket)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(current.closeCode(), null);
    current.ws.close();
  } finally {
    delete process.env.ALLOW_LEGACY_WS_TOKEN;
  }
});

test("/auth/table/5 does not issue a token", async () => {
  const res = await request(app).post("/api/v1/auth/table/5").send({});
  assert.equal(res.status, 404);
  const place = await fixture();
  const issued = await request(app).post(`/api/v1/auth/table/${place.table.qrCode}`);
  assert.equal(issued.status, 200);
  assert.equal(typeof issued.body.token, "string");
});

test("restaurant A cannot read restaurant B resources", async () => {
  const a = await fixture();
  const b = await fixture();
  const created = await createOrder(staffCtx(b), {
    clientOrderId: randomUUID(),
    tableId: String(b.table._id),
    items: itemsOf(b.item),
  });
  const employeeB = await Employee.create({
    restaurantId: b.restaurant._id,
    employee: `other-${randomUUID().slice(0, 8)}`,
    email: `other-${randomUUID().slice(0, 8)}@example.com`,
    password: passwordHash,
    position: "waiter",
    role: "waiter",
  });
  const routes = [
    ["get", `/api/v1/menu-items/${b.item._id}`],
    ["put", `/api/v1/menu-items/${b.item._id}`, { inStock: false }],
    ["delete", `/api/v1/menu-items/${b.item._id}`],
    ["get", `/api/v1/table/${b.table._id}`],
    ["put", `/api/v1/table/${b.table._id}`, { capacity: 2 }],
    ["delete", `/api/v1/table/${b.table._id}`],
    ["post", `/api/v1/table/${b.table._id}/qr`],
    ["get", `/api/v1/orders/${created.order._id}`],
    ["get", `/api/v1/employee/${employeeB._id}`],
    ["put", `/api/v1/employee/${employeeB._id}`, { position: "kitchen" }],
    ["delete", `/api/v1/employee/${employeeB._id}`],
    ["post", `/api/v1/sessions/${created.order.sessionId}/close`],
  ];
  for (const [method, url, body] of routes) {
    const res = await request(app)[method](url)
      .set("Authorization", `Bearer ${a.token}`)
      .send(body || {});
    assert.equal(res.status, 404, `${method} ${url} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  const sales = await request(app)
    .get("/api/v1/statistics/sales")
    .set("Authorization", `Bearer ${a.token}`);
  assert.equal(sales.status, 200);
  assert.equal(sales.body.totalCents, 0);
  const board = await request(app)
    .get("/api/v1/staff/board")
    .set("Authorization", `Bearer ${a.token}`);
  assert.equal(
    board.body.orders.some((order) => order.clientOrderId === created.order.clientOrderId),
    false
  );
});

test("websocket create acks once and a wrong table number does not retarget the event", async () => {
  const place = await fixture();
  const other = await Table.create({
    restaurantId: place.restaurant._id,
    tableNumber: 2,
    capacity: 2,
  });
  const sessionA = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const sessionB = await openOrJoinSessionSafe(place.restaurant._id, other._id);
  const guestA = await connect(generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId: sessionA._id,
  }));
  const guestB = await connect(generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: other._id,
    sessionId: sessionB._id,
  }));
  const staff = await connect(place.token);
  const created = await createOrder(staffCtx(place), {
    clientOrderId: randomUUID(),
    sessionId: String(sessionA._id),
    items: itemsOf(place.item),
  });
  const requestId = randomUUID();
  staff.ws.send(JSON.stringify({
    type: "order.status",
    requestId,
    payload: {
      orderId: created.order._id,
      status: "accepted",
      tableNum: String(other.tableNumber),
      tableId: String(other._id),
    },
  }));
  const ack = await waitFor(staff.messages, (message) => message.requestId === requestId);
  assert.equal(ack.ok, true);
  assert.equal(ack.data.order.status, "accepted");
  const seenByA = await waitFor(
    guestA.messages,
    (message) => message.type === "event" && message.event === "order.statusChanged"
  );
  assert.equal(seenByA.data.orderId, created.order._id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    guestB.messages.some((message) => message.data?.orderId === created.order._id),
    false
  );
  guestA.ws.close();
  guestB.ws.close();
  staff.ws.close();
});

test("unknown socket messages are validation acks and floods are throttled", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  const requestId = randomUUID();
  staff.ws.send(JSON.stringify({ type: "nope", requestId, payload: {} }));
  const ack = await waitFor(staff.messages, (message) => message.requestId === requestId);
  assert.equal(ack.ok, false);
  assert.equal(ack.error.code, "VALIDATION");

  const ids = Array.from({ length: 12 }, () => randomUUID());
  for (const id of ids) {
    staff.ws.send(JSON.stringify({ type: "nope", requestId: id, payload: {} }));
  }
  const start = Date.now();
  while (Date.now() - start < 2000) {
    const got = ids.filter((id) => staff.messages.some((message) => message.requestId === id));
    if (got.length === ids.length) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const throttled = staff.messages.filter((message) => message.error?.code === "RATE_LIMITED");
  assert.ok(throttled.length >= 1);
  assert.equal(typeof throttled[0].error.details.retryAfterMs, "number");
  assert.equal(await waitForClose(staff, 4008), 4008);
});

test("inStock toggles reach guest and staff sockets", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const guest = await connect(generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId: session._id,
  }));
  const staff = await connect(place.token);
  const updated = await request(app)
    .put(`/api/v1/menu-items/${place.item._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ inStock: false });
  assert.equal(updated.status, 200);
  const guestEvent = await waitFor(
    guest.messages,
    (message) => message.type === "event" && message.event === "menu.updated",
    2000
  );
  const staffEvent = await waitFor(
    staff.messages,
    (message) => message.type === "event" && message.event === "menu.updated",
    2000
  );
  assert.equal(guestEvent.data.inStock, false);
  assert.equal(staffEvent.data.inStock, false);
  guest.ws.close();
  staff.ws.close();
});

test("an internal emit without a matching secret is rejected and a valid one is broadcast", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  const res = await request(app)
    .post("/internal/emit")
    .set("x-internal-secret", process.env.INTERNAL_SECRET)
    .send({
      restaurantId: String(place.restaurant._id),
      fanout: true,
      message: { type: "event", event: "menu.updated", data: { inStock: true } },
    });
  assert.equal(res.status, 202);
  const event = await waitFor(staff.messages, (message) => message.event === "menu.updated");
  assert.equal(event.data.inStock, true);
  staff.ws.close();
});

test("vercel publishes by notifying render instead of local sockets", async () => {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (...args) => {
    calls.push(args);
    return { ok: true };
  };
  process.env.DEPLOY_TARGET = "vercel";
  process.env.RENDER_INTERNAL_URL = "https://render.example";
  clearPublished();
  try {
    publish({
      restaurantId: new mongoose.Types.ObjectId().toString(),
      fanout: true,
      message: { type: "event", event: "menu.updated", data: { inStock: false } },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0][0]), "https://render.example/internal/emit");
    assert.equal(calls[0][1].headers["x-internal-secret"], process.env.INTERNAL_SECRET);
  } finally {
    global.fetch = original;
    process.env.DEPLOY_TARGET = "local";
  }
});

test("a failed order log includes restaurant, session, and request id", async () => {
  const place = await fixture();
  await MenuItem.updateOne(
    { _id: place.item._id, restaurantId: place.restaurant._id },
    { inStock: false }
  );
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  clearCapturedLogs();
  const requestId = randomUUID();
  await assert.rejects(() =>
    createOrder(guestCtx(place, session, requestId), {
      clientOrderId: randomUUID(),
      items: itemsOf(place.item),
    })
  );
  const line = capturedLogs.find((entry) => entry && entry.requestId === requestId);
  assert.ok(line, "expected a log line for the failed order");
  assert.equal(String(line.restaurantId), String(place.restaurant._id));
  assert.equal(String(line.sessionId), String(session._id));
});

test("expired tokens are closed with 4001", async () => {
  const place = await fixture();
  const token = jwt.sign(
    {
      id: String(place.employee._id),
      role: "employee",
      position: "admin",
      restaurantId: String(place.restaurant._id),
    },
    process.env.JWT_SECRET,
    { expiresIn: 1, algorithm: "HS256" }
  );
  const staff = await connect(token);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  staff.ws.send(JSON.stringify({ type: "nope", requestId: randomUUID(), payload: {} }));
  const start = Date.now();
  while (staff.closeCode() !== 4001 && Date.now() - start < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(staff.closeCode(), 4001);
});

test("a disallowed origin is rejected on upgrade", async () => {
  const place = await fixture();
  process.env.CORS_ORIGIN = "https://app.example";
  try {
    await assert.rejects(() => connect(place.token, { origin: "https://evil.example" }));
    const allowed = await connect(place.token, { origin: "https://app.example" });
    allowed.ws.close();
  } finally {
    delete process.env.CORS_ORIGIN;
  }
});

test("acks, events, and the staff board share one order shape", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  const clientOrderId = randomUUID();
  const ack = await ask(staff, "order.create", {
    clientOrderId,
    tableId: String(place.table._id),
    items: itemsOf(place.item, 2),
  });
  assert.equal(ack.ok, true);
  const openedAt = staff.messages.findIndex((message) => message.event === "session.opened");
  const createdAt = staff.messages.findIndex(
    (message) => message.event === "order.created" && message.data.order?.clientOrderId === clientOrderId
  );
  assert.ok(openedAt >= 0 && createdAt > openedAt);
  assert.equal(staff.messages[openedAt].data.session.status, "open");
  assert.equal(staff.messages[openedAt].data.session.tableNumber, place.table.tableNumber);
  assert.equal(staff.messages[openedAt].data.session.closedAt, null);

  const eventOrder = staff.messages[createdAt].data.order;
  const board = await request(app)
    .get("/api/v1/staff/board")
    .set("Authorization", `Bearer ${place.token}`);
  const boardOrder = board.body.orders.find((order) => order._id === ack.data.order._id);
  assert.equal(JSON.stringify(eventOrder), JSON.stringify(ack.data.order));
  assert.equal(JSON.stringify(boardOrder), JSON.stringify(ack.data.order));
  assert.equal(ack.data.order.rev, 1);
  assert.equal(ack.data.order.__v, undefined);
  assert.equal(ack.data.order.items[0].status, undefined);
  assert.match(ack.data.order.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(board.body.sessions[0]._id, ack.data.order.sessionId);
  assert.equal(board.body.sessions[0].__v, undefined);
  staff.ws.close();
});

test("resending order.create returns the same ack and emits order.created once", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  const clientOrderId = randomUUID();
  const payload = {
    clientOrderId,
    tableId: String(place.table._id),
    items: itemsOf(place.item),
  };
  const acks = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    acks.push(await ask(staff, "order.create", payload));
  }
  assert.equal(acks.every((ack) => ack.ok), true);
  assert.equal(JSON.stringify(acks[1].data.order), JSON.stringify(acks[0].data.order));
  assert.equal(JSON.stringify(acks[2].data.order), JSON.stringify(acks[0].data.order));
  const created = staff.messages.filter(
    (message) => message.event === "order.created" && message.data.order?.clientOrderId === clientOrderId
  );
  assert.equal(created.length, 1);
  assert.equal(await Order.countDocuments({ restaurantId: place.restaurant._id, clientOrderId }), 1);
  staff.ws.close();
});

test("statistics report sales per day, dish, and category in the restaurant's time zone", async () => {
  const place = await fixture();
  const beer = await MenuItem.create({
    restaurantId: place.restaurant._id,
    title: "Bier",
    description: "desc",
    priceCents: 400,
    image: "x.png",
    categoryId: (await categoryIn(place.restaurant._id, "drinks", "bar"))._id,
    inStock: true,
  });
  const order = async (items) =>
    (
      await createOrder(staffCtx(place), {
        clientOrderId: randomUUID(),
        tableId: String(place.table._id),
        items,
      })
    ).order;
  const late = await order([...itemsOf(place.item, 2), ...itemsOf(beer, 3)]);
  const next = await order(itemsOf(beer, 1));
  const cancelled = await order(itemsOf(place.item, 5));
  const move = (id, set) => Order.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, set);
  // 23:30 UTC is already the next day in Berlin, where this restaurant is.
  await move(late._id, { $set: { createdAt: new Date("2026-09-27T23:30:00Z") } });
  await move(next._id, { $set: { createdAt: new Date("2026-09-29T10:00:00Z") } });
  // Orders placed before line items carried their category still count.
  await move(next._id, { $unset: { "items.$[].category": "" } });
  await move(cancelled._id, { $set: { status: "cancelled", createdAt: new Date("2026-09-29T11:00:00Z") } });

  const get = (url) =>
    request(app).get(`/api/v1/statistics${url}`).set("Authorization", `Bearer ${place.token}`);
  const range = "start_date=2026-09-27T00:00:00Z&end_date=2026-09-30T00:00:00Z";

  const summary = await get(`/summary?${range}`);
  assert.equal(summary.status, 200);
  assert.deepEqual(summary.body, {
    ordersCount: 2,
    totalCents: 3600,
    averageOrderCents: 1800,
    itemsSold: 6,
    topItem: { menu_item: "Bier", numSold: 4, totalCents: 1600 },
  });
  const allTime = await get("/summary");
  assert.equal(allTime.body.totalCents, 3600);
  const empty = await get("/summary?start_date=2020-01-01T00:00:00Z&end_date=2020-01-02T00:00:00Z");
  assert.deepEqual(empty.body, {
    ordersCount: 0,
    totalCents: 0,
    averageOrderCents: 0,
    itemsSold: 0,
    topItem: null,
  });

  const byDay = await get(`/orders/by-date?${range}`);
  assert.equal(byDay.status, 200);
  assert.deepEqual(
    byDay.body.map(({ date, ordersCount, totalCents }) => ({ date, ordersCount, totalCents })),
    [
      { date: "2026-09-28", ordersCount: 1, totalCents: 3200 },
      { date: "2026-09-29", ordersCount: 1, totalCents: 400 },
    ]
  );
  const byMonth = await get("/orders/by-date?group_by=month");
  assert.deepEqual(
    byMonth.body.map(({ date, ordersCount }) => ({ date, ordersCount })),
    [{ date: "2026-09", ordersCount: 2 }]
  );

  const top = await get("/sales/menu-items?limit=1");
  assert.deepEqual(
    top.body.map(({ menu_item, numSold, totalCents }) => ({ menu_item, numSold, totalCents })),
    [{ menu_item: "Bier", numSold: 4, totalCents: 1600 }]
  );

  const categories = await get(`/sales/categories?${range}`);
  assert.equal(categories.status, 200);
  assert.deepEqual(categories.body, [
    { date: "2026-09-28", category: "drinks", numSold: 3, totalCents: 1200 },
    { date: "2026-09-28", category: "food", numSold: 2, totalCents: 2000 },
    { date: "2026-09-29", category: "drinks", numSold: 1, totalCents: 400 },
  ]);
  const categoriesByMonth = await get("/sales/categories?group_by=month");
  assert.deepEqual(categoriesByMonth.body, [
    { date: "2026-09", category: "drinks", numSold: 4, totalCents: 1600 },
    { date: "2026-09", category: "food", numSold: 2, totalCents: 2000 },
  ]);

  const halfRange = await get("/summary?start_date=2026-09-27T00:00:00Z");
  assert.equal(halfRange.status, 400);
});

test("a new restaurant starts with the default categories in menu order", async () => {
  const suffix = randomUUID().slice(0, 8);
  const { employee } = await registerRestaurant({
    restaurantName: `Defaults ${suffix}`,
    slug: `defaults-${suffix}`,
    employee: "Owner Name",
    email: `defaults-${suffix}@example.com`,
    password: "supersecret1",
  });
  const listed = await request(app)
    .get("/api/v1/categories")
    .set("Authorization", `Bearer ${generateToken(employee)}`);
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.map((category) => category.name),
    [
      "Starters", "Soups", "Salads", "Pizza", "Pasta", "Burgers", "Main Courses",
      "Sides", "Desserts", "Soft Drinks", "Hot Drinks", "Beer", "Wine", "Cocktails",
    ]
  );
  assert.equal(listed.body.find((category) => category.name === "Beer").station, "bar");
  assert.equal(listed.body.find((category) => category.name === "Pizza").station, "kitchen");
});

test("owners manage categories: unique names, station, order, and delete only when empty", async () => {
  await Category.init();
  const place = await fixture();
  const as = (method, url) =>
    request(app)[method](`/api/v1/categories${url}`).set("Authorization", `Bearer ${place.token}`);
  const names = async () => (await as("get", "")).body.map((category) => category.name);

  const cocktails = await as("post", "").send({ name: "Cocktails", station: "bar" });
  assert.equal(cocktails.status, 201);
  assert.equal(cocktails.body.station, "bar");
  const again = await as("post", "").send({ name: " cocktails ", station: "bar" });
  assert.equal(again.status, 409);
  assert.equal(again.body.message, "A category with this name already exists");
  const badStation = await as("post", "").send({ name: "Shots", station: "cellar" });
  assert.equal(badStation.status, 400);
  assert.deepEqual(await names(), ["food", "Cocktails"]);

  const renamed = await as("put", `/${cocktails.body._id}`).send({ name: "Signature Cocktails" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, "Signature Cocktails");
  assert.equal(renamed.body.station, "bar");

  const moved = await as("post", `/${cocktails.body._id}/move`).send({ direction: "up" });
  assert.equal(moved.status, 200);
  assert.deepEqual(await names(), ["Signature Cocktails", "food"]);
  const stuck = await as("post", `/${cocktails.body._id}/move`).send({ direction: "up" });
  assert.equal(stuck.status, 200);
  assert.deepEqual(await names(), ["Signature Cocktails", "food"]);

  const food = await categoryIn(place.restaurant._id);
  const inUse = await as("delete", `/${food._id}`);
  assert.equal(inUse.status, 409);
  assert.equal(inUse.body.message, "Move its 1 item to another category first");
  const emptied = await as("delete", `/${cocktails.body._id}`);
  assert.equal(emptied.status, 204);
  assert.deepEqual(await names(), ["food"]);
});

test("owners and admins read and save the restaurant's legal details; other staff cannot", async () => {
  const place = await fixture();
  const owner = await Employee.create({
    restaurantId: place.restaurant._id,
    employee: `owner-${randomUUID().slice(0, 8)}`,
    email: `owner-${randomUUID().slice(0, 8)}@example.com`,
    password: passwordHash,
    position: "owner",
    role: "owner",
  });
  const asWho = (who) => (method) =>
    request(app)[method]("/api/v1/restaurant/legal").set("Authorization", `Bearer ${generateToken(who)}`);
  const asOwner = asWho(owner);
  const asAdmin = asWho(place.employee);

  const empty = await asOwner("get");
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, {
    legalName: null,
    address: { street: null, zip: null, city: null, country: "DE" },
    taxNumber: null,
    vatId: null,
  });
  assert.equal(hasCompleteLegalDetails(await Restaurant.findById(place.restaurant._id)), false);

  const details = {
    legalName: "Pizzeria Roma GmbH",
    address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin", country: "DE" },
    taxNumber: "27/123/45678",
  };
  const saved = await asOwner("put").send(details);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { ...details, vatId: null });
  assert.deepEqual((await asAdmin("get")).body, { ...details, vatId: null });
  assert.equal(hasCompleteLegalDetails(await Restaurant.findById(place.restaurant._id)), true);

  const byAdmin = await asAdmin("put").send({ ...details, taxNumber: undefined, vatId: "DE123456789" });
  assert.equal(byAdmin.status, 200);
  assert.equal(byAdmin.body.taxNumber, null);
  assert.equal(byAdmin.body.vatId, "DE123456789");

  const noTaxIds = await asOwner("put").send({ ...details, taxNumber: "" });
  assert.equal(noTaxIds.status, 400);
  assert.equal(noTaxIds.body.code, "VALIDATION");
  assert.ok(noTaxIds.body.details.fields.taxNumber);
  const badAddress = await asOwner("put").send({
    ...details,
    legalName: "",
    address: { street: "", zip: "1011", city: "" },
  });
  assert.equal(badAddress.status, 400);
  for (const field of ["legalName", "address.street", "address.zip", "address.city"]) {
    assert.ok(badAddress.body.details.fields[field], field);
  }
  assert.equal((await asOwner("get")).body.vatId, "DE123456789");

  for (const position of ["waiter", "kitchen", "staff"]) {
    const staff = await Employee.create({
      restaurantId: place.restaurant._id,
      employee: `${position}-${randomUUID().slice(0, 8)}`,
      email: `${position}-${randomUUID().slice(0, 8)}@example.com`,
      password: passwordHash,
      position,
      role: position,
    });
    assert.equal((await asWho(staff)("get")).status, 403, position);
    assert.equal((await asWho(staff)("put").send(details)).status, 403, position);
  }
});

test("orders go to the station of the item's category; a change affects new orders only", async () => {
  const place = await fixture();
  const beerCategory = await categoryIn(place.restaurant._id, "Beer", "bar");
  const beer = await MenuItem.create({
    restaurantId: place.restaurant._id,
    title: "Pils",
    priceCents: 400,
    categoryId: beerCategory._id,
  });
  const order = async () =>
    (
      await createOrder(staffCtx(place), {
        clientOrderId: randomUUID(),
        tableId: String(place.table._id),
        items: itemsOf(beer),
      })
    ).order;
  const first = await order();
  assert.equal(first.items[0].station, "bar");

  const changed = await request(app)
    .put(`/api/v1/categories/${beerCategory._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ station: "kitchen" });
  assert.equal(changed.status, 200);
  const second = await order();
  assert.equal(second.items[0].station, "kitchen");
  const firstNow = await Order.findOne({ _id: first._id, restaurantId: place.restaurant._id });
  assert.equal(firstNow.items[0].station, "bar");
});

test("a category's VAT rate defaults from its station and only accepts known rates", async () => {
  const place = await fixture();
  const as = (method, url) =>
    request(app)[method](`/api/v1/categories${url}`).set("Authorization", `Bearer ${place.token}`);

  const shots = await as("post", "").send({ name: "Shots", station: "bar" });
  assert.equal(shots.status, 201);
  assert.equal(shots.body.vatRate, "NORMAL");
  const mains = await as("post", "").send({ name: "Mains", station: "kitchen" });
  assert.equal(mains.body.vatRate, "REDUCED_1");
  const takeaway = await as("post", "").send({ name: "Takeaway Drinks", station: "bar", vatRate: "REDUCED_1" });
  assert.equal(takeaway.status, 201);
  assert.equal(takeaway.body.vatRate, "REDUCED_1");

  const bad = await as("post", "").send({ name: "Wrong", station: "bar", vatRate: "FOO" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "VALIDATION");
  const badUpdate = await as("put", `/${shots.body._id}`).send({ vatRate: "FOO" });
  assert.equal(badUpdate.status, 400);
  assert.equal(badUpdate.body.code, "VALIDATION");

  const changed = await as("put", `/${shots.body._id}`).send({ vatRate: "REDUCED_1" });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.vatRate, "REDUCED_1");
  const listed = (await as("get", "")).body;
  assert.equal(listed.find((category) => category.name === "Shots").vatRate, "REDUCED_1");
  assert.equal(listed.find((category) => category.name === "food").vatRate, "REDUCED_1");
});

test("order lines copy the category's VAT rate; a later change affects new orders only", async () => {
  const place = await fixture();
  const beerCategory = await categoryIn(place.restaurant._id, "Beer", "bar");
  assert.equal(beerCategory.vatRate, "NORMAL");
  const beer = await MenuItem.create({
    restaurantId: place.restaurant._id,
    title: "Pils",
    priceCents: 400,
    categoryId: beerCategory._id,
  });
  const order = async () =>
    (
      await createOrder(staffCtx(place), {
        clientOrderId: randomUUID(),
        tableId: String(place.table._id),
        items: [...itemsOf(beer), ...itemsOf(place.item)],
      })
    ).order;
  const rateOf = (placed, title) => placed.items.find((item) => item.title === title).vatRate;
  const first = await order();
  assert.equal(rateOf(first, "Pils"), "NORMAL");
  assert.equal(rateOf(first, "Pizza"), "REDUCED_1");

  const changed = await request(app)
    .put(`/api/v1/categories/${beerCategory._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ vatRate: "REDUCED_1" });
  assert.equal(changed.status, 200);
  const second = await order();
  assert.equal(rateOf(second, "Pils"), "REDUCED_1");
  const firstNow = await Order.findOne({ _id: first._id, restaurantId: place.restaurant._id });
  assert.equal(firstNow.items.find((item) => item.title === "Pils").vatRate, "NORMAL");
});

test("an order saved before lines had a VAT rate still loads and serializes", async () => {
  const place = await fixture();
  const placed = (
    await createOrder(staffCtx(place), {
      clientOrderId: randomUUID(),
      tableId: String(place.table._id),
      items: itemsOf(place.item),
    })
  ).order;
  await Order.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(placed._id) },
    { $unset: { "items.$[].vatRate": "" } }
  );
  const read = await getOrder(place.restaurant._id, placed._id);
  assert.equal(read.items[0].title, "Pizza");
  assert.equal(read.items[0].vatRate, null);
  const doc = await Order.findOne({ _id: placed._id, restaurantId: place.restaurant._id });
  await doc.validate();
});

// A restaurant with a bar item next to the fixture's kitchen item.
const withBeer = async () => {
  const place = await fixture();
  const beer = await MenuItem.create({
    restaurantId: place.restaurant._id,
    title: "Pils",
    priceCents: 400,
    categoryId: (await categoryIn(place.restaurant._id, "Beer", "bar"))._id,
  });
  const order = async (items, ctx = staffCtx(place)) =>
    (
      await createOrder(ctx, {
        clientOrderId: randomUUID(),
        tableId: String(place.table._id),
        items,
      })
    ).order;
  const move = async (orderId, status, station) =>
    (await changeStatus(staffCtx(place), { orderId, status, station })).order;
  const statuses = (order) =>
    Object.fromEntries(order.tickets.map((ticket) => [ticket.station, ticket.status]));
  return { place, beer, order, move, statuses };
};

test("drinks and food in one order get a ticket each, and each station moves its own", async () => {
  const { place, beer, order, move, statuses } = await withBeer();
  const mixed = await order([...itemsOf(beer, 2), ...itemsOf(place.item, 1)]);
  assert.equal(mixed.status, "pending");
  assert.deepEqual(statuses(mixed), { kitchen: "pending", bar: "pending" });
  const drinksOnly = await order(itemsOf(beer));
  assert.deepEqual(statuses(drinksOnly), { bar: "pending" });
  await assert.rejects(
    () => move(drinksOnly._id, "accepted", "kitchen"),
    (error) => error.code === "NOT_FOUND"
  );

  // The bar serves the beers while the kitchen has not even accepted.
  clearPublished();
  const accepted = await move(mixed._id, "accepted", "bar");
  assert.deepEqual(statuses(accepted), { kitchen: "pending", bar: "accepted" });
  assert.equal(accepted.status, "pending");
  assert.equal(accepted.rev, 2);
  const event = published.find((entry) => entry.message?.event === "order.statusChanged").message.data;
  assert.equal(event.station, "bar");
  assert.equal(event.status, "pending");
  assert.deepEqual(event.tickets, accepted.tickets);
  for (const status of ["preparing", "ready", "served"]) await move(mixed._id, status, "bar");

  // Any started ticket locks the order, and a ticket cannot skip a step.
  await assert.rejects(
    () => updateOrder(staffCtx(place), { orderId: mixed._id, items: itemsOf(beer, 1) }),
    (error) => error.code === "INVALID_TRANSITION" && error.details.from === "served"
  );
  await assert.rejects(
    () => move(mixed._id, "ready", "kitchen"),
    (error) => error.code === "INVALID_TRANSITION" && error.details.from === "pending"
  );

  await move(mixed._id, "accepted", "kitchen");
  const cooking = await move(mixed._id, "preparing", "kitchen");
  assert.deepEqual(statuses(cooking), { kitchen: "preparing", bar: "served" });
  assert.equal(cooking.status, "preparing");

  // A client that does not name a station moves the ticket holding the order back.
  const ready = await move(mixed._id, "ready");
  assert.deepEqual(statuses(ready), { kitchen: "ready", bar: "served" });
  const served = await move(mixed._id, "served", "kitchen");
  assert.equal(served.status, "served");

  const stored = await Order.findOne({ _id: mixed._id, restaurantId: place.restaurant._id });
  assert.deepEqual(
    stored.items.map((line) => [line.station, line.status]).sort(),
    [["bar", "served"], ["kitchen", "served"]]
  );
  assert.deepEqual(
    stored.statusHistory.slice(1, 3).map((entry) => [entry.status, entry.station]),
    [["accepted", "bar"], ["preparing", "bar"]]
  );
});

test("kitchen and bar moving their tickets of one order at the same moment both succeed", async () => {
  const { place, beer, order, move, statuses } = await withBeer();
  for (let round = 0; round < 5; round += 1) {
    const mixed = await order([...itemsOf(beer, 1), ...itemsOf(place.item, 1)]);
    for (const status of ["accepted", "preparing", "ready", "served"]) {
      await Promise.all([move(mixed._id, status, "kitchen"), move(mixed._id, status, "bar")]);
    }
    const stored = await Order.findOne({ _id: mixed._id, restaurantId: place.restaurant._id });
    assert.deepEqual(statuses(stored), { kitchen: "served", bar: "served" });
    assert.equal(stored.rev, 9);
  }

  // The same ticket moved twice at once is still a mistake: one of them fails.
  const mixed = await order([...itemsOf(beer, 1), ...itemsOf(place.item, 1)]);
  const results = await Promise.allSettled([
    move(mixed._id, "accepted", "bar"),
    move(mixed._id, "accepted", "bar"),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(results.find((result) => result.status === "rejected").reason.code, "INVALID_TRANSITION");
});

test("staff can cancel one ticket; its lines leave the bill, the stock count, and the statistics", async () => {
  const { place, beer, order, move, statuses } = await withBeer();
  const mixed = await order([...itemsOf(beer, 2), ...itemsOf(place.item, 1)]);
  assert.equal(mixed.totalCents, 1800);
  await move(mixed._id, "accepted", "bar");

  const session = await TableSession.findOne({ _id: mixed.sessionId, restaurantId: place.restaurant._id });
  const asGuest = guestCtx(place, session);
  await assert.rejects(
    () => cancelOrder(asGuest, { orderId: mixed._id, reason: "changed mind" }),
    (error) => error.code === "INVALID_TRANSITION" && error.details.from === "accepted"
  );
  await assert.rejects(
    () => cancelOrder(asGuest, { orderId: mixed._id, station: "kitchen" }),
    (error) => error.code === "FORBIDDEN"
  );

  clearPublished();
  const { order: noPizza } = await cancelOrder(staffCtx(place), {
    orderId: mixed._id,
    station: "kitchen",
    reason: "no dough",
  });
  assert.deepEqual(statuses(noPizza), { kitchen: "cancelled", bar: "accepted" });
  assert.equal(noPizza.tickets.find((ticket) => ticket.station === "kitchen").cancelReason, "no dough");
  assert.equal(noPizza.status, "accepted");
  assert.equal(noPizza.totalCents, 800);
  const event = published.find((entry) => entry.message?.event === "order.statusChanged").message.data;
  assert.equal(event.station, "kitchen");
  assert.equal(event.reason, "no dough");
  assert.equal(event.totalCents, 800);

  const sold = async (item) =>
    (await MenuItem.findOne({ _id: item._id, restaurantId: place.restaurant._id })).numSold;
  assert.equal(await sold(place.item), 0);
  assert.equal(await sold(beer), 2);
  const bill = await getSessionBill(staffCtx(place), mixed.sessionId);
  assert.equal(bill.totalCents, 800);
  assert.equal((await getTotalSales(place.restaurant._id, {})).totalCents, 800);
  const byItem = await getSalesByMenuItem(place.restaurant._id, {});
  assert.deepEqual(byItem.map((row) => [row.menu_item, row.numSold]), [["Pils", 2]]);

  await assert.rejects(
    () => cancelOrder(staffCtx(place), { orderId: mixed._id, station: "kitchen" }),
    (error) => error.code === "INVALID_TRANSITION"
  );

  // The order is cancelled only when its last ticket is.
  const { order: gone } = await cancelOrder(staffCtx(place), { orderId: mixed._id, reason: "left" });
  assert.equal(gone.status, "cancelled");
  assert.equal(await sold(beer), 0);
  assert.equal((await getSessionBill(staffCtx(place), mixed.sessionId)).orders.length, 0);
});

test("editing a pending order rebuilds its tickets", async () => {
  const { place, beer, order, statuses } = await withBeer();
  const pizzaOnly = await order(itemsOf(place.item));
  assert.deepEqual(statuses(pizzaOnly), { kitchen: "pending" });
  const edit = async (items) =>
    (await updateOrder(staffCtx(place), { orderId: pizzaOnly._id, items })).order;
  assert.deepEqual(statuses(await edit([...itemsOf(place.item), ...itemsOf(beer)])), {
    kitchen: "pending",
    bar: "pending",
  });
  assert.deepEqual(statuses(await edit(itemsOf(beer))), { bar: "pending" });
});

test("an order saved before tickets existed is worked as one ticket per station", async () => {
  const { place, beer, order, move, statuses } = await withBeer();
  const old = await order([...itemsOf(beer), ...itemsOf(place.item)]);
  await Order.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(old._id) },
    { $set: { status: "accepted", "items.$[].status": "accepted" }, $unset: { tickets: "" } }
  );
  const read = await getOrder(place.restaurant._id, old._id);
  assert.deepEqual(statuses(read), { kitchen: "accepted", bar: "accepted" });
  const moved = await move(old._id, "preparing", "bar");
  assert.deepEqual(statuses(moved), { kitchen: "accepted", bar: "preparing" });
});

test("menu items need no image or description; links must be https and the category ours", async () => {
  const place = await fixture();
  const other = await fixture();
  const drinks = await categoryIn(place.restaurant._id, "Soft Drinks", "bar");
  const create = (body) =>
    request(app)
      .post("/api/v1/menu-items")
      .set("Authorization", `Bearer ${place.token}`)
      .send({ priceCents: 300, categoryId: String(drinks._id), ...body });

  const plain = await create({ title: "Cola 0.33" });
  assert.equal(plain.status, 201);
  assert.equal(plain.body.image, null);
  assert.equal(plain.body.description, "");
  assert.equal(plain.body.category, "Soft Drinks");
  assert.equal(plain.body.station, "bar");

  const insecure = await create({ title: "Fanta", image: "http://img.example/fanta.jpg" });
  assert.equal(insecure.status, 400);
  const linked = await create({ title: "Sprite", image: "https://img.example/sprite.jpg" });
  assert.equal(linked.status, 201);
  assert.equal(linked.body.image, "https://img.example/sprite.jpg");
  const cleared = await request(app)
    .put(`/api/v1/menu-items/${linked.body._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ image: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.image, null);

  const foreign = await create({
    title: "Water",
    categoryId: String((await categoryIn(other.restaurant._id))._id),
  });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.message, "Unknown category");
  const missing = await create({ title: "Juice", categoryId: undefined });
  assert.equal(missing.status, 400);
});

test("menu items take only an integer priceCents and never answer with a float price", async () => {
  const place = await fixture();
  const food = await categoryIn(place.restaurant._id);
  const auth = (req) => req.set("Authorization", `Bearer ${place.token}`);
  const create = (body) =>
    auth(request(app).post("/api/v1/menu-items")).send({ categoryId: String(food._id), ...body });
  const update = (body) => auth(request(app).put(`/api/v1/menu-items/${place.item._id}`)).send(body);

  for (const body of [
    { title: "Soup", priceCents: 12.5 },
    { title: "Soup", price: 12.5 },
    { title: "Soup", price: 12.5, priceCents: 1250 },
    { title: "Soup", priceCents: 0 },
    { title: "Soup", priceCents: "1250" },
    { title: "Soup" },
  ]) {
    const rejected = await create(body);
    assert.equal(rejected.status, 400, JSON.stringify(body));
    assert.equal(rejected.body.code, "VALIDATION", JSON.stringify(body));
  }
  for (const body of [{ priceCents: 12.5 }, { price: 12.5 }, { priceCents: -100 }]) {
    const rejected = await update(body);
    assert.equal(rejected.status, 400, JSON.stringify(body));
    assert.equal(rejected.body.code, "VALIDATION", JSON.stringify(body));
  }

  const created = await create({ title: "Soup", priceCents: 650 });
  assert.equal(created.status, 201);
  assert.equal(created.body.priceCents, 650);
  assert.equal("price" in created.body, false);
  const updated = await update({ priceCents: 1250 });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.priceCents, 1250);
  assert.equal("price" in updated.body, false);

  const stored = await MenuItem.findOne({ _id: created.body._id, restaurantId: place.restaurant._id }).lean();
  assert.equal("price" in stored, false);

  // A row the migration has not reached yet keeps its float price in the database.
  await MenuItem.collection.updateOne({ _id: place.item._id }, { $set: { price: 12.5 } });
  const responses = [
    await auth(request(app).get("/api/v1/menu-items")),
    await auth(request(app).get(`/api/v1/menu-items/${place.item._id}`)),
    await request(app).get(`/api/v1/r/${place.restaurant.slug}/menu-items`),
    await request(app).get(`/api/v1/r/${place.restaurant.slug}/menu-items/${place.item._id}`),
  ];
  for (const response of responses) {
    assert.equal(response.status, 200);
    for (const item of [response.body].flat()) {
      assert.equal("price" in item, false, `${response.req.path} answered with price`);
      assert.equal(Number.isInteger(item.priceCents), true);
    }
  }
});

test("the guest menu follows category order, hides empty categories, and lists popular items first", async () => {
  const place = await fixture();
  const drinks = await categoryIn(place.restaurant._id, "Drinks", "bar");
  await categoryIn(place.restaurant._id, "Nothing Here", "kitchen");
  const food = await categoryIn(place.restaurant._id);
  const add = (title, categoryId, popular = false) =>
    MenuItem.create({
      restaurantId: place.restaurant._id,
      title,
      priceCents: 500,
      categoryId,
      popular,
    });
  await add("Zucchini Fries", food._id, true);
  await add("Apple Salad", food._id);
  await add("Cola", drinks._id);

  const menu = await request(app).get(`/api/v1/r/${place.restaurant.slug}/menu-items`);
  assert.equal(menu.status, 200);
  assert.deepEqual(
    menu.body.map((item) => item.title),
    ["Zucchini Fries", "Apple Salad", "Pizza", "Cola"]
  );
  assert.equal(menu.body.find((item) => item.title === "Cola").station, "bar");
  assert.equal(menu.body.find((item) => item.title === "Cola").category, "Drinks");

  const categories = await request(app).get(`/api/v1/r/${place.restaurant.slug}/menu-items/category`);
  assert.deepEqual(categories.body, ["food", "Drinks"]);
});

test("image uploads are signed for the restaurant's own Cloudinary folder", async () => {
  const place = await fixture();
  const sign = () =>
    request(app)
      .post("/api/v1/menu-items/upload-signature")
      .set("Authorization", `Bearer ${place.token}`);
  const saved = {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  };
  try {
    delete process.env.CLOUDINARY_API_SECRET;
    const unconfigured = await sign();
    assert.equal(unconfigured.status, 503);

    Object.assign(process.env, {
      CLOUDINARY_CLOUD_NAME: "demo-cloud",
      CLOUDINARY_API_KEY: "123456",
      CLOUDINARY_API_SECRET: "shh",
    });
    const signed = await sign();
    assert.equal(signed.status, 200);
    const folder = `plate-vista/${place.restaurant._id}/menu`;
    assert.equal(signed.body.folder, folder);
    assert.equal(signed.body.cloudName, "demo-cloud");
    assert.equal(signed.body.apiKey, "123456");
    assert.equal(
      signed.body.signature,
      createHash("sha1").update(`folder=${folder}&timestamp=${signed.body.timestamp}shh`).digest("hex")
    );
    assert.equal(JSON.stringify(signed.body).includes("shh"), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a guest message sent while the socket's session is still being checked is not lost", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  // Hold the connection's session lookup until the first message is on the wire.
  const realFindOne = TableSession.findOne;
  let releaseLookup;
  const lookupHeld = new Promise((resolve) => {
    releaseLookup = resolve;
  });
  TableSession.findOne = function (...args) {
    TableSession.findOne = realFindOne;
    return lookupHeld.then(() => realFindOne.apply(this, args));
  };
  try {
    const guest = await connect(generateTableToken({
      restaurantId: place.restaurant._id,
      tableId: place.table._id,
      sessionId: session._id,
    }));
    const requestId = randomUUID();
    guest.ws.send(JSON.stringify({
      type: "order.create",
      requestId,
      payload: { clientOrderId: randomUUID(), items: itemsOf(place.item) },
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseLookup();
    const ack = await waitFor(
      guest.messages,
      (message) => message.type === "ack" && message.requestId === requestId
    );
    assert.equal(ack.ok, true, JSON.stringify(ack));
  } finally {
    TableSession.findOne = realFindOne;
    releaseLookup();
  }
});

const holdSessionLookup = () => {
  const realFindOne = TableSession.findOne;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  TableSession.findOne = function (...args) {
    TableSession.findOne = realFindOne;
    return held.then(() => realFindOne.apply(this, args));
  };
  return {
    release: () => release(),
    restore: () => {
      TableSession.findOne = realFindOne;
      release();
    },
  };
};

const sendOrder = (client, item) => {
  const requestId = randomUUID();
  client.ws.send(JSON.stringify({
    type: "order.create",
    requestId,
    payload: { clientOrderId: randomUUID(), items: itemsOf(item) },
  }));
  return requestId;
};

test("10 guest messages sent while the session is checked are all handled and acked ok", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const lookup = holdSessionLookup();
  try {
    const guest = await connect(generateTableToken({
      restaurantId: place.restaurant._id,
      tableId: place.table._id,
      sessionId: session._id,
    }));
    const requestIds = Array.from({ length: 10 }, () => sendOrder(guest, place.item));
    await new Promise((resolve) => setTimeout(resolve, 50));
    lookup.release();
    for (const requestId of requestIds) {
      const ack = await waitFor(
        guest.messages,
        (message) => message.type === "ack" && message.requestId === requestId
      );
      assert.equal(ack.ok, true, JSON.stringify(ack));
    }
    assert.equal(guest.closeCode(), null);
  } finally {
    lookup.restore();
  }
});

test("an 11th guest message sent while the session is checked closes the socket with 1008", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const lookup = holdSessionLookup();
  try {
    const guest = await connect(generateTableToken({
      restaurantId: place.restaurant._id,
      tableId: place.table._id,
      sessionId: session._id,
    }));
    for (let i = 0; i < 11; i += 1) sendOrder(guest, place.item);
    assert.equal(await waitForClose(guest, 1008), 1008);
    lookup.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(guest.messages.filter((message) => message.type === "ack").length, 0);
    assert.equal(await Order.countDocuments({ restaurantId: place.restaurant._id, sessionId: session._id }), 0);
    assert.equal(roomSize(sessionRoom(place.restaurant._id, session._id)), 0);
  } finally {
    lookup.restore();
  }
});

test("out of stock, validation, and permission errors include structured details", async () => {
  const place = await fixture();
  const other = await Table.create({
    restaurantId: place.restaurant._id,
    tableNumber: 8,
    capacity: 2,
  });
  const sessionA = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const sessionB = await openOrJoinSessionSafe(place.restaurant._id, other._id);
  const guestA = await connect(generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId: sessionA._id,
  }));
  const guestB = await connect(generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: other._id,
    sessionId: sessionB._id,
  }));
  const staff = await connect(place.token);

  await MenuItem.updateOne(
    { _id: place.item._id, restaurantId: place.restaurant._id },
    { inStock: false }
  );
  const stockAck = await ask(guestA, "order.create", {
    clientOrderId: randomUUID(),
    items: itemsOf(place.item),
  });
  assert.equal(stockAck.ok, false);
  assert.equal(stockAck.error.code, "OUT_OF_STOCK");
  assert.deepEqual(stockAck.error.details.productIds, [String(place.item._id)]);
  await MenuItem.updateOne(
    { _id: place.item._id, restaurantId: place.restaurant._id },
    { inStock: true }
  );

  const zero = await ask(staff, "order.create", {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: [{ productId: String(place.item._id), quantity: 0 }],
  });
  assert.equal(zero.error.code, "VALIDATION");
  assert.equal(zero.error.details.fields["items.0.quantity"], "must be >= 1");

  const tooMany = await ask(staff, "order.create", {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: [{ productId: String(place.item._id), quantity: 100 }],
  });
  assert.equal(tooMany.error.code, "VALIDATION");
  assert.equal(tooMany.error.details.fields["items.0.quantity"], "must be <= 99");

  const notes = await ask(staff, "order.create", {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: [{ productId: String(place.item._id), quantity: 1, notes: "n".repeat(201) }],
  });
  assert.equal(notes.error.code, "VALIDATION");
  assert.equal(notes.error.details.fields["items.0.notes"], "must be at most 200 characters");

  const items = Array.from({ length: 51 }, () => ({
    productId: new mongoose.Types.ObjectId().toString(),
    quantity: 1,
  }));
  const oversized = await ask(staff, "order.create", {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items,
  });
  assert.equal(oversized.error.code, "VALIDATION");
  assert.equal(oversized.error.details.fields.items, "must contain at most 50 items");
  staff.ws.close();
  const orders = await connect(place.token);

  const missingTarget = await ask(orders, "order.create", {
    clientOrderId: randomUUID(),
    items: itemsOf(place.item),
  });
  assert.equal(missingTarget.error.code, "VALIDATION");

  const guestOrder = await ask(guestA, "order.create", {
    clientOrderId: randomUUID(),
    sessionId: String(sessionB._id),
    tableId: String(other._id),
    items: itemsOf(place.item),
  });
  assert.equal(guestOrder.ok, true);
  assert.equal(guestOrder.data.order.sessionId, String(sessionA._id));

  const staffOnTable = await ask(orders, "order.create", {
    clientOrderId: randomUUID(),
    tableId: String(place.table._id),
    items: itemsOf(place.item),
  });
  assert.equal(staffOnTable.ok, true);
  assert.equal(staffOnTable.data.order.sessionId, String(sessionA._id));

  const staffOnSession = await ask(orders, "order.create", {
    clientOrderId: randomUUID(),
    sessionId: String(sessionB._id),
    items: itemsOf(place.item),
  });
  assert.equal(staffOnSession.ok, true);
  assert.equal(staffOnSession.data.order.sessionId, String(sessionB._id));

  const guestEdit = await ask(guestA, "order.update", {
    orderId: guestOrder.data.order._id,
    items: itemsOf(place.item, 2),
  });
  assert.equal(guestEdit.ok, true);
  assert.equal(guestEdit.data.order.rev, guestOrder.data.order.rev + 1);

  const foreignEdit = await ask(guestB, "order.update", {
    orderId: guestOrder.data.order._id,
    items: itemsOf(place.item, 1),
  });
  assert.equal(foreignEdit.ok, false);
  assert.equal(foreignEdit.error.code, "NOT_FOUND");

  const staffEdit = await ask(orders, "order.update", {
    orderId: staffOnTable.data.order._id,
    items: itemsOf(place.item, 2),
  });
  assert.equal(staffEdit.ok, true);

  const guestStatus = await ask(guestA, "order.status", {
    orderId: guestOrder.data.order._id,
    status: "accepted",
  });
  assert.equal(guestStatus.error.code, "FORBIDDEN");

  const accepted = await ask(orders, "order.status", {
    orderId: staffOnTable.data.order._id,
    status: "accepted",
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.data.order.rev, staffEdit.data.order.rev + 1);
  assert.equal(
    orders.messages.find((message) => message.data?.orderId === staffOnTable.data.order._id && message.event === "order.statusChanged").data.rev,
    accepted.data.order.rev
  );

  const guestEditAccepted = await ask(guestA, "order.update", {
    orderId: staffOnTable.data.order._id,
    items: itemsOf(place.item, 1),
  });
  assert.equal(guestEditAccepted.error.code, "INVALID_TRANSITION");
  assert.equal(guestEditAccepted.error.details.from, "accepted");

  const staffEditAccepted = await ask(orders, "order.update", {
    orderId: staffOnTable.data.order._id,
    items: itemsOf(place.item, 1),
  });
  assert.equal(staffEditAccepted.error.code, "INVALID_TRANSITION");

  const guestCancelAccepted = await ask(guestA, "order.cancel", {
    orderId: staffOnTable.data.order._id,
    reason: "too late",
  });
  assert.equal(guestCancelAccepted.error.code, "INVALID_TRANSITION");
  assert.deepEqual(guestCancelAccepted.error.details, { from: "accepted", to: "cancelled" });

  const staffCancelAccepted = await ask(orders, "order.cancel", {
    orderId: staffOnTable.data.order._id,
    reason: "comp",
  });
  assert.equal(staffCancelAccepted.ok, true);
  assert.equal(staffCancelAccepted.data.order.status, "cancelled");

  const guestCancel = await ask(guestA, "order.cancel", {
    orderId: guestOrder.data.order._id,
    reason: "changed mind",
  });
  assert.equal(guestCancel.ok, true);
  const guestCancelEvent = guestA.messages.find(
    (message) => message.event === "order.statusChanged" && message.data?.orderId === guestOrder.data.order._id
  );
  assert.equal(guestCancelEvent.data.status, "cancelled");
  assert.equal(guestCancelEvent.data.reason, "changed mind");

  const foreignCancel = await ask(guestA, "order.cancel", {
    orderId: staffOnSession.data.order._id,
    reason: "nope",
  });
  assert.equal(foreignCancel.error.code, "NOT_FOUND");

  orders.ws.close();
  const later = await connect(place.token);
  const preparing = await ask(later, "order.create", {
    clientOrderId: randomUUID(),
    sessionId: String(sessionB._id),
    items: itemsOf(place.item),
  });
  await ask(later, "order.status", { orderId: preparing.data.order._id, status: "accepted" });
  await ask(later, "order.status", { orderId: preparing.data.order._id, status: "preparing" });
  const cancelPreparing = await ask(later, "order.cancel", {
    orderId: preparing.data.order._id,
    reason: "burnt",
  });
  assert.equal(cancelPreparing.error.code, "INVALID_TRANSITION");
  assert.deepEqual(cancelPreparing.error.details, { from: "preparing", to: "cancelled" });

  const staffCancelPending = await ask(later, "order.cancel", {
    orderId: staffOnSession.data.order._id,
    reason: "guest left",
  });
  assert.equal(staffCancelPending.ok, true);
  assert.equal(staffCancelPending.data.order.status, "cancelled");

  guestA.ws.close();
  guestB.ws.close();
  later.ws.close();
});

test("the 11th message within 10s is RATE_LIMITED", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  const ids = Array.from({ length: 11 }, () => randomUUID());
  const send = (id) => staff.ws.send(JSON.stringify({ type: "nope", requestId: id, payload: {} }));
  // Admitted first: until then the server holds only 10 messages, and closes the socket on the 11th.
  send(ids[0]);
  await waitFor(staff.messages, (message) => message.requestId === ids[0]);
  for (const id of ids.slice(1)) send(id);
  const last = await waitFor(staff.messages, (message) => message.requestId === ids[10]);
  assert.equal(last.error.code, "RATE_LIMITED");
  assert.ok(last.error.details.retryAfterMs > 0);
  const tenth = staff.messages.find((message) => message.requestId === ids[9]);
  assert.equal(tenth.error.code, "VALIDATION");
  staff.ws.close();
});

test("a message larger than 16 KB closes the socket with 1009", async () => {
  const place = await fixture();
  const staff = await connect(place.token);
  staff.ws.send("x".repeat(17 * 1024));
  assert.equal(await waitForClose(staff, 1009, 3000), 1009);
});

test("a menu price change reaches guest sockets as menu.updated", async () => {
  const place = await fixture();
  const session = await openOrJoinSessionSafe(place.restaurant._id, place.table._id);
  const guest = await connect(generateTableToken({
    restaurantId: place.restaurant._id,
    tableId: place.table._id,
    sessionId: session._id,
  }));
  const updated = await request(app)
    .put(`/api/v1/menu-items/${place.item._id}`)
    .set("Authorization", `Bearer ${place.token}`)
    .send({ priceCents: 1250 });
  assert.equal(updated.status, 200);
  const event = await waitFor(guest.messages, (message) => message.event === "menu.updated");
  assert.equal(event.data._id, String(place.item._id));
  assert.equal(event.data.priceCents, 1250);
  assert.equal(event.data.title, "Pizza");
  assert.equal(event.data.inStock, true);
  assert.equal(event.data.category, "food");
  assert.equal(event.data.archived, false);
  guest.ws.close();
});

test("websocket tickets expire in 60s and reject a normal API JWT", async () => {
  const place = await fixture();
  const issued = await request(app)
    .post("/api/v1/ws-ticket")
    .set("Authorization", `Bearer ${place.token}`);
  assert.equal(issued.status, 200);
  const decoded = jwt.verify(issued.body.ticket, process.env.JWT_SECRET);
  assert.equal(decoded.purpose, "ws");
  assert.ok(decoded.exp - decoded.iat <= 60);

  const live = await openSocket(`ticket=${encodeURIComponent(issued.body.ticket)}`);
  assert.equal(live.ws.readyState, WebSocket.OPEN);
  live.ws.close();

  const rejected = await openSocket(`ticket=${encodeURIComponent(place.token)}`);
  assert.equal(await waitForClose(rejected, 4003), 4003);

  const expired = jwt.sign(
    {
      id: String(place.employee._id),
      role: "employee",
      restaurantId: String(place.restaurant._id),
      purpose: "ws",
      exp: Math.floor(Date.now() / 1000) - 10,
    },
    process.env.JWT_SECRET,
    { algorithm: "HS256" }
  );
  const old = await openSocket(`ticket=${encodeURIComponent(expired)}`);
  assert.equal(await waitForClose(old, 4001), 4001);
});

test("an unknown protocol version is closed with 4000", async () => {
  const place = await fixture();
  const client = await connect(place.token, { query: "v=99" });
  assert.equal(await waitForClose(client, 4000), 4000);
  const current = await connect(place.token, { query: "v=2" });
  current.ws.close();
});

const AUTHENTICATED_ROUTES = [
  "POST /api/v1/ws-ticket",
  "GET /api/v1/auth/user",
  "GET /api/v1/users/:id",
  "PUT /api/v1/users/:id",
  "DELETE /api/v1/users/:id",
  "GET /api/v1/employee",
  "POST /api/v1/employee",
  "GET /api/v1/employee/:id",
  "PUT /api/v1/employee/:id",
  "DELETE /api/v1/employee/:id",
  "GET /api/v1/menu-items",
  "GET /api/v1/menu-items/category",
  "POST /api/v1/menu-items",
  "GET /api/v1/menu-items/:id",
  "PUT /api/v1/menu-items/:id",
  "DELETE /api/v1/menu-items/:id",
  "POST /api/v1/menu-items/upload-signature",
  "POST /api/v1/menu-imports/upload-signature",
  "POST /api/v1/menu-imports",
  "GET /api/v1/menu-imports/current",
  "PATCH /api/v1/menu-imports/current/items/:itemId",
  "PATCH /api/v1/menu-imports/current/categories/:categoryId",
  "DELETE /api/v1/menu-imports/current",
  "POST /api/v1/menu-imports/current/confirm",
  "GET /api/v1/categories",
  "POST /api/v1/categories",
  "PUT /api/v1/categories/:id",
  "POST /api/v1/categories/:id/move",
  "DELETE /api/v1/categories/:id",
  "GET /api/v1/orders",
  "POST /api/v1/orders",
  "GET /api/v1/orders/:id",
  "PUT /api/v1/orders/:id",
  "PUT /api/v1/orders/:id/status",
  "DELETE /api/v1/orders/:id",
  "GET /api/v1/sessions/:id/bill",
  "GET /api/v1/sessions/:id/receipt-token",
  "POST /api/v1/sessions/:id/close",
  "POST /api/v1/sessions/:id/payments",
  "POST /api/v1/sessions/:id/refunds",
  "POST /api/v1/sessions/:id/refunds/:refundId/retry",
  "GET /api/v1/sessions/:id/online-payment",
  "POST /api/v1/sessions/:id/online-payment",
  "POST /api/v1/sessions/:id/online-payment/cancel",
  "POST /api/v1/sessions/:id/card-reader-payment",
  "POST /api/v1/sessions/:id/card-reader-payment/test-card",
  "POST /api/v1/sessions/:id/card-reader-payment/retry",
  "POST /api/v1/sessions/:id/card-reader-payment/cancel",
  "GET /api/v1/table",
  "POST /api/v1/table",
  "GET /api/v1/table/:id",
  "POST /api/v1/table/:id/qr",
  "PUT /api/v1/table/:id",
  "DELETE /api/v1/table/:id",
  "GET /api/v1/statistics/sales",
  "GET /api/v1/statistics/summary",
  "GET /api/v1/statistics/sales/categories",
  "GET /api/v1/statistics/sales/menu-items",
  "GET /api/v1/statistics/sales/payment-methods",
  "GET /api/v1/statistics/orders/by-date",
  "GET /api/v1/statistics/customers/top",
  "GET /api/v1/statistics/:id/orders",
  "GET /api/v1/staff/board",
  "GET /api/v1/restaurant/legal",
  "PUT /api/v1/restaurant/legal",
  "GET /api/v1/restaurant/settings",
  "PATCH /api/v1/restaurant/settings",
  "GET /api/v1/restaurant/profile",
  "PUT /api/v1/restaurant/profile",
  "POST /api/v1/restaurant/profile/logo-upload-signature",
  "GET /api/v1/restaurant/payout-account",
  "POST /api/v1/restaurant/payout-account",
  "PATCH /api/v1/restaurant/payout-account",
  "GET /api/v1/restaurant/online-payment-refunds",
  "GET /api/v1/restaurant/refunds/attention",
  "GET /api/v1/restaurant/card-readers",
  "POST /api/v1/restaurant/card-readers",
  "POST /api/v1/restaurant/card-readers/simulated",
  "DELETE /api/v1/restaurant/card-readers/:id",
  "GET /api/v1/tse",
  "POST /api/v1/tse/setup",
  "GET /api/v1/tse/failed",
  "POST /api/v1/tse/failed/:kind/:id/retry",
];

const joinPath = (prefix, path) => {
  const base = (prefix || "").replace(/\/$/, "");
  if (!path || path === "/") return base || "/";
  return `${base}/${path.replace(/^\//, "")}`.replace(/\/+/g, "/");
};

const layerPath = (layer) => {
  if (!layer.regexp || layer.regexp.fast_slash) return "";
  const cleaned = layer.regexp.source
    .replace(/^\^/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\\(.)/g, "$1");
  return cleaned.startsWith("/") ? cleaned : "";
};

const collectAuthenticatedRoutes = (expressApp) => {
  const found = [];
  const walk = (stack, prefix, parentAuthenticated) => {
    const routerAuthenticated = parentAuthenticated || (stack || []).some((layer) => !layer.route && layer.name === "requireAuth");
    for (const layer of stack || []) {
      if (layer.route) {
        const routeAuthenticated = routerAuthenticated || layer.route.stack.some((entry) => entry.name === "requireAuth");
        if (!routeAuthenticated) continue;
        for (const [method, enabled] of Object.entries(layer.route.methods)) {
          if (!enabled) continue;
          found.push(`${method.toUpperCase()} ${joinPath(prefix, layer.route.path)}`);
        }
      } else if (Array.isArray(layer.handle?.stack)) {
        walk(layer.handle.stack, joinPath(prefix, layerPath(layer)), routerAuthenticated);
      }
    }
  };
  walk(expressApp._router.stack, "", false);
  return found.sort();
};

const PUBLIC_MENU_KEYS = new Set([
  "_id",
  "title",
  "description",
  "priceCents",
  "image",
  "category",
  "inStock",
  "station",
  "popular",
]);

test("cross-tenant lists, creates, stats, public menu, and sockets stay inside restaurant A", async () => {
  const exercised = new Set();
  const cover = (method, path) => exercised.add(`${method} ${path}`);
  const a = await fixture();
  const b = await fixture();
  const tag = randomUUID().slice(0, 8);
  const hidden = await MenuItem.create({
    restaurantId: a.restaurant._id,
    title: `Hidden ${tag}`,
    description: "archived",
    priceCents: 200,
    image: "h.png",
    categoryId: (await categoryIn(a.restaurant._id))._id,
    inStock: false,
    archived: true,
  });
  const secret = await MenuItem.create({
    restaurantId: b.restaurant._id,
    title: `Secret ${tag}`,
    description: "other restaurant",
    priceCents: 800,
    image: "s.png",
    categoryId: (await categoryIn(b.restaurant._id, `secret-${tag}`))._id,
    inStock: true,
  });
  const userA = await User.create({
    username: `ua${tag}`,
    email: `ua-${tag}@example.com`,
    password: passwordHash,
  });
  const userB = await User.create({
    username: `ub${tag}`,
    email: `ub-${tag}@example.com`,
    password: passwordHash,
  });
  const orderA = await createOrder(staffCtx(a), {
    clientOrderId: randomUUID(),
    tableId: String(a.table._id),
    items: itemsOf(a.item, 2),
  });
  const orderB = await createOrder(staffCtx(b), {
    clientOrderId: randomUUID(),
    tableId: String(b.table._id),
    items: itemsOf(b.item, 5),
  });
  await Order.updateOne(
    { _id: orderA.order._id, restaurantId: a.restaurant._id },
    { $set: { userId: userA._id } }
  );
  await Order.updateOne(
    { _id: orderB.order._id, restaurantId: b.restaurant._id },
    { $set: { userId: userB._id } }
  );
  const foreignIds = [
    b.restaurant._id,
    b.item._id,
    secret._id,
    b.table._id,
    b.employee._id,
    orderB.order._id,
    orderB.order.sessionId,
    userB._id,
  ].map(String);
  const asA = (method, url) => request(app)[method](url).set("Authorization", `Bearer ${a.token}`);
  const assertOnlyA = (body, expectedIds, label) => {
    const rows = Array.isArray(body) ? body : body.orders;
    assert.equal(rows.length, expectedIds.size, label);
    for (const row of rows) assert.equal(expectedIds.has(String(row._id)), true, label);
    const blob = JSON.stringify(body);
    for (const id of foreignIds) assert.equal(blob.includes(id), false, `${label} leaked ${id}`);
  };

  const menuIds = new Set(
    (await MenuItem.find({ restaurantId: a.restaurant._id, archived: false }).select("_id")).map((doc) => String(doc._id))
  );
  const menu = await asA("get", "/api/v1/menu-items");
  cover("GET", "/api/v1/menu-items");
  assert.equal(menu.status, 200);
  assertOnlyA(menu.body, menuIds, "menu");
  assert.equal(menu.body.some((item) => String(item._id) === String(hidden._id)), false);

  const categories = await asA("get", "/api/v1/menu-items/category");
  cover("GET", "/api/v1/menu-items/category");
  assert.equal(categories.status, 200);
  assert.equal(categories.body.includes(`secret-${tag}`), false);
  assert.deepEqual(categories.body.sort(), ["food"]);

  const tableIds = new Set(
    (await Table.find({ restaurantId: a.restaurant._id }).select("_id")).map((doc) => String(doc._id))
  );
  const tables = await asA("get", "/api/v1/table");
  cover("GET", "/api/v1/table");
  assert.equal(tables.status, 200);
  assertOnlyA(tables.body, tableIds, "tables");

  const employeeIds = new Set(
    (await Employee.find({ restaurantId: a.restaurant._id }).select("_id")).map((doc) => String(doc._id))
  );
  const employees = await asA("get", "/api/v1/employee");
  cover("GET", "/api/v1/employee");
  assert.equal(employees.status, 200);
  assertOnlyA(employees.body, employeeIds, "employees");

  const orderIds = new Set(
    (await Order.find({ restaurantId: a.restaurant._id }).select("_id")).map((doc) => String(doc._id))
  );
  const orders = await asA("get", "/api/v1/orders");
  cover("GET", "/api/v1/orders");
  assert.equal(orders.status, 200);
  assert.equal(orders.body.total, orderIds.size);
  assertOnlyA(orders.body, orderIds, "orders");

  const bMenuBefore = await MenuItem.countDocuments({ restaurantId: b.restaurant._id });
  const createdMenu = await asA("post", "/api/v1/menu-items").send({
    title: `Bisque ${tag}`,
    description: "soup",
    priceCents: 400,
    image: "https://img.example/b.png",
    categoryId: String((await categoryIn(a.restaurant._id))._id),
    restaurantId: String(b.restaurant._id),
  });
  cover("POST", "/api/v1/menu-items");
  assert.equal(createdMenu.status, 201);
  assert.equal(String(createdMenu.body.restaurantId), String(a.restaurant._id));
  assert.ok(await MenuItem.findOne({ _id: createdMenu.body._id, restaurantId: a.restaurant._id }));
  assert.equal(await MenuItem.countDocuments({ restaurantId: b.restaurant._id }), bMenuBefore);

  // B's category: invisible to A, and A can neither change, move, delete, nor use it.
  const bCategory = await categoryIn(b.restaurant._id, `B-only ${tag}`);
  const aCategories = await asA("get", "/api/v1/categories");
  cover("GET", "/api/v1/categories");
  assert.equal(aCategories.status, 200);
  assert.equal(JSON.stringify(aCategories.body).includes(`B-only ${tag}`), false);
  const aCategory = await asA("post", "/api/v1/categories").send({
    name: `A-new ${tag}`,
    station: "bar",
    restaurantId: String(b.restaurant._id),
  });
  cover("POST", "/api/v1/categories");
  assert.equal(aCategory.status, 201);
  assert.ok(await Category.findOne({ _id: aCategory.body._id, restaurantId: a.restaurant._id }));
  for (const [method, url, body, pattern] of [
    ["put", `/api/v1/categories/${bCategory._id}`, { name: "taken over" }, "PUT /api/v1/categories/:id"],
    ["post", `/api/v1/categories/${bCategory._id}/move`, { direction: "up" }, "POST /api/v1/categories/:id/move"],
    ["delete", `/api/v1/categories/${bCategory._id}`, {}, "DELETE /api/v1/categories/:id"],
  ]) {
    const res = await asA(method, url).send(body);
    cover(method.toUpperCase(), pattern.split(" ")[1]);
    assert.equal(res.status, 404, pattern);
  }
  // Legal details: A only ever reads and writes its own restaurant's.
  await Restaurant.updateOne(
    { _id: b.restaurant._id },
    { $set: { "legal.legalName": `B Legal ${tag}`, "legal.taxNumber": "11/111/11111" } }
  );
  const aLegal = await asA("get", "/api/v1/restaurant/legal");
  cover("GET", "/api/v1/restaurant/legal");
  assert.equal(aLegal.status, 200);
  assert.equal(JSON.stringify(aLegal.body).includes(`B Legal ${tag}`), false);
  const aLegalSaved = await asA("put", "/api/v1/restaurant/legal").send({
    restaurantId: String(b.restaurant._id),
    legalName: `A Legal ${tag}`,
    address: { street: "Weg 2", zip: "20095", city: "Hamburg" },
    vatId: "DE999999999",
  });
  cover("PUT", "/api/v1/restaurant/legal");
  assert.equal(aLegalSaved.status, 200);
  const bLegalNow = await Restaurant.findById(b.restaurant._id).lean();
  assert.equal(bLegalNow.legal.legalName, `B Legal ${tag}`);
  assert.equal(bLegalNow.legal.vatId ?? null, null);
  // Restaurant type and switches: A only ever reads and changes its own.
  await Restaurant.updateOne({ _id: b.restaurant._id }, { $set: { type: "imbiss" } });
  const aSettings = await asA("get", "/api/v1/restaurant/settings");
  cover("GET", "/api/v1/restaurant/settings");
  assert.equal(aSettings.status, 200);
  assert.equal(aSettings.body.type, "restaurant");
  const aSettingsSaved = await asA("patch", "/api/v1/restaurant/settings").send({
    restaurantId: String(b.restaurant._id),
    pickupEnabled: true,
  });
  cover("PATCH", "/api/v1/restaurant/settings");
  assert.equal(aSettingsSaved.status, 200);
  assert.equal((await Restaurant.findById(b.restaurant._id).lean()).pickupEnabled, false);
  // Restaurant Profile: A only ever reads and writes its own, and cannot use B's logo.
  const bHours = { mon: [{ open: "08:00", close: "09:00" }] };
  await Restaurant.updateOne({ _id: b.restaurant._id }, { $set: { "profile.openingHours": bHours } });
  const aProfile = await asA("get", "/api/v1/restaurant/profile");
  cover("GET", "/api/v1/restaurant/profile");
  assert.equal(aProfile.status, 200);
  assert.deepEqual(aProfile.body.openingHours.mon, []);
  const bLogo = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME || "demo"}/image/upload/v1/plate-vista/${b.restaurant._id}/logo/b.png`;
  const aProfileWithBLogo = await asA("put", "/api/v1/restaurant/profile").send({ logoUrl: bLogo });
  cover("PUT", "/api/v1/restaurant/profile");
  assert.equal(aProfileWithBLogo.status, 400);
  const aProfileSaved = await asA("put", "/api/v1/restaurant/profile").send({
    restaurantId: String(b.restaurant._id),
    openingHours: { tue: [{ open: "10:00", close: "11:00" }] },
  });
  assert.equal(aProfileSaved.status, 200);
  const bProfileNow = await Restaurant.findById(b.restaurant._id).lean();
  assert.deepEqual(bProfileNow.profile.openingHours.mon, bHours.mon);
  assert.deepEqual(bProfileNow.profile.openingHours.tue, []);
  const logoSignature = await asA("post", "/api/v1/restaurant/profile/logo-upload-signature");
  cover("POST", "/api/v1/restaurant/profile/logo-upload-signature");
  if (logoSignature.status === 200) {
    assert.equal(logoSignature.body.folder, `plate-vista/${a.restaurant._id}/logo`);
  } else {
    assert.equal(logoSignature.status, 503);
  }
  // TSE: A sees only its own (inactive) TSE and cannot set up B's.
  await Restaurant.updateOne(
    { _id: b.restaurant._id },
    { $set: { tse: { tssId: `b-tss-${tag}`, tssSerial: `b-serial-${tag}`, clientId: `b-client-${tag}`, setupStep: "DONE", setupAt: new Date() } } }
  );
  const aTse = await asA("get", "/api/v1/tse");
  cover("GET", "/api/v1/tse");
  assert.equal(aTse.status, 200);
  assert.deepEqual(aTse.body, { active: false, failedSignatures: 0 });
  const aTseSetup = await asA("post", "/api/v1/tse/setup").send({ restaurantId: String(b.restaurant._id) });
  cover("POST", "/api/v1/tse/setup");
  // A's legal details are complete by now; this suite configures no fiskaly.
  assert.equal(aTseSetup.status, 500);
  assert.equal(aTseSetup.body.code, "INTERNAL");
  assert.equal(JSON.stringify(aTseSetup.body).includes(tag), false);
  assert.equal((await Restaurant.findById(b.restaurant._id).lean()).tse.tssSerial, `b-serial-${tag}`);
  // B's failed signature is neither counted, listed nor retried for A.
  await Order.updateOne(
    { _id: orderB.order._id, restaurantId: b.restaurant._id },
    { $set: { tse: { status: "FAILED", retryCount: 20, lastError: `b-error-${tag}` } } }
  );
  assert.equal((await asA("get", "/api/v1/tse")).body.failedSignatures, 0);
  const aFailed = await asA("get", "/api/v1/tse/failed");
  cover("GET", "/api/v1/tse/failed");
  assert.equal(aFailed.status, 200);
  assert.deepEqual(aFailed.body, { items: [] });
  const aRetry = await asA("post", `/api/v1/tse/failed/ORDER/${orderB.order._id}/retry`);
  cover("POST", "/api/v1/tse/failed/:kind/:id/retry");
  assert.equal(aRetry.status, 404);
  const bFailedNow = await Order.findOne({ _id: orderB.order._id, restaurantId: b.restaurant._id }).lean();
  assert.equal(bFailedNow.tse.retryCount, 20);
  // B's refunded Late Payments are not listed for A.
  await OnlinePaymentRefund.create({
    restaurantId: b.restaurant._id,
    sessionId: orderB.order.sessionId,
    tableId: b.table._id,
    tableNumber: 1,
    checkoutSessionId: `cs_b_${tag}`,
    paymentIntentId: `pi_b_${tag}`,
    amountCents: 100,
    reason: "BILL_NOT_FROZEN",
    refundedAt: new Date(),
  });
  const aRefunds = await asA("get", "/api/v1/restaurant/online-payment-refunds");
  cover("GET", "/api/v1/restaurant/online-payment-refunds");
  assert.equal(aRefunds.status, 200);
  assert.deepEqual(aRefunds.body, { items: [], nextBefore: null });
  // Refunds that need attention: A's list never shows B's.
  const bRefund = await Refund.create({
    restaurantId: b.restaurant._id,
    sessionId: orderB.order.sessionId,
    paymentId: new mongoose.Types.ObjectId(),
    clientRefundId: `refund-${tag}`,
    method: "ONLINE",
    lines: [{ productId: hidden._id, title: "Beer", quantity: 1, unitPriceCents: 450, lineTotalCents: 450, vatRate: "NORMAL" }],
    amountCents: 450,
    reason: "Sold out",
  });
  const aAttention = await asA("get", "/api/v1/restaurant/refunds/attention");
  cover("GET", "/api/v1/restaurant/refunds/attention");
  assert.deepEqual([aAttention.status, aAttention.body], [200, { items: [] }]);
  // Payout Account: A's owner reads and sets up only A's, never B's.
  const bStripeAccountId = `acct_b_${tag}`;
  await Restaurant.updateOne(
    { _id: b.restaurant._id },
    { $set: { payoutAccount: { stripeAccountId: bStripeAccountId, chargesEnabled: true, detailsSubmitted: true } } }
  );
  const ownerA = await Employee.create({
    restaurantId: a.restaurant._id,
    employee: `owner-${tag}`,
    email: `owner-${tag}@example.com`,
    password: passwordHash,
    position: "owner",
    role: "owner",
  });
  const asOwnerA = (method, url) =>
    request(app)[method](url).set("Authorization", `Bearer ${generateToken(ownerA)}`);
  const stripe = createFakeStripe();
  setStripeClient(stripe);
  process.env.DASHBOARD_URL = "https://dashboard.example.com";
  try {
    const aPayout = await asOwnerA("get", "/api/v1/restaurant/payout-account");
    cover("GET", "/api/v1/restaurant/payout-account");
    assert.deepEqual(aPayout.body, { connected: false, chargesEnabled: false, detailsSubmitted: false, onlinePaymentsEnabled: true });
    const aOnboarding = await asOwnerA("post", "/api/v1/restaurant/payout-account").send({ restaurantId: String(b.restaurant._id) });
    cover("POST", "/api/v1/restaurant/payout-account");
    assert.equal(aOnboarding.status, 200);
    assert.equal(JSON.stringify(aOnboarding.body).includes(bStripeAccountId), false);
    assert.equal(stripe.accountsCreated(), 1);
    assert.equal(
      stripe.calls.some(([op, params]) => op === "v2.core.accountLinks.create" && params.account === bStripeAccountId),
      false
    );
    assert.equal((await Restaurant.findById(b.restaurant._id).lean()).payoutAccount.stripeAccountId, bStripeAccountId);
    const aSwitch = await asOwnerA("patch", "/api/v1/restaurant/payout-account").send({
      onlinePaymentsEnabled: false,
      restaurantId: String(b.restaurant._id),
    });
    cover("PATCH", "/api/v1/restaurant/payout-account");
    assert.equal(aSwitch.status, 200, JSON.stringify(aSwitch.body));
    assert.equal((await Restaurant.findById(a.restaurant._id).lean()).payoutAccount.onlinePaymentsEnabled, false);
    assert.notEqual((await Restaurant.findById(b.restaurant._id).lean()).payoutAccount.onlinePaymentsEnabled, false);
    // Card readers: A neither sees nor removes B's, and A's own Payout
    // Account (not B's ready one) decides whether A may add one.
    const bReader = await CardReader.create({
      restaurantId: b.restaurant._id,
      stripeAccountId: bStripeAccountId,
      stripeReaderId: `tmr_b_${tag}`,
      name: `B reader ${tag}`,
      deviceType: "stripe_s700",
      status: "online",
    });
    const aReaders = await asOwnerA("get", "/api/v1/restaurant/card-readers");
    cover("GET", "/api/v1/restaurant/card-readers");
    assert.equal(aReaders.status, 200, JSON.stringify(aReaders.body));
    assert.deepEqual(aReaders.body.items, []);
    assert.equal(aReaders.body.payoutAccountReady, false);
    const aAddReader = await asOwnerA("post", "/api/v1/restaurant/card-readers").send({
      registrationCode: stripe.pairingCode(),
      name: "Sneaky",
      restaurantId: String(b.restaurant._id),
    });
    cover("POST", "/api/v1/restaurant/card-readers");
    assert.equal(aAddReader.status, 409, JSON.stringify(aAddReader.body));
    const aAddSimulated = await asOwnerA("post", "/api/v1/restaurant/card-readers/simulated").send({
      name: "Sneaky",
      restaurantId: String(b.restaurant._id),
    });
    cover("POST", "/api/v1/restaurant/card-readers/simulated");
    assert.equal(aAddSimulated.status, 409, JSON.stringify(aAddSimulated.body));
    const aRemoveReader = await asOwnerA("delete", `/api/v1/restaurant/card-readers/${bReader._id}`);
    cover("DELETE", "/api/v1/restaurant/card-readers/:id");
    assert.equal(aRemoveReader.status, 404);
    assert.equal(stripe.calls.some(([op]) => op.startsWith("terminal.")), false);
    assert.ok(await CardReader.findOne({ _id: bReader._id, restaurantId: b.restaurant._id }));
  } finally {
    setStripeClient(null);
    delete process.env.DASHBOARD_URL;
  }
  const bCategoryNow = await Category.findOne({ _id: bCategory._id, restaurantId: b.restaurant._id });
  assert.equal(bCategoryNow.name, `B-only ${tag}`);
  const intoB = await asA("post", "/api/v1/menu-items").send({
    title: `Sneaky ${tag}`,
    priceCents: 400,
    categoryId: String(bCategory._id),
  });
  assert.equal(intoB.status, 400);

  const signature = await asA("post", "/api/v1/menu-items/upload-signature");
  cover("POST", "/api/v1/menu-items/upload-signature");
  if (signature.status === 200) {
    assert.equal(signature.body.folder, `plate-vista/${a.restaurant._id}/menu`);
  } else {
    assert.equal(signature.status, 503);
  }

  // Menu Import: A neither sees, edits, confirms nor discards B's Import Draft, nor imports B's photos.
  const bSource = {
    url: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME || "demo"}/image/upload/v1/plate-vista/${b.restaurant._id}/imports/b.jpg`,
    kind: "photo",
    bytes: 1000,
    name: "b.jpg",
  };
  const bDraft = await ImportDraft.create({
    restaurantId: b.restaurant._id,
    status: "ready",
    sources: [bSource],
    items: [{ title: "B's import", priceCents: 500, categoryId: bCategory._id }],
    proposedCategories: [{ name: "B's new category", station: "bar", vatRate: "NORMAL" }],
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const importSignature = await asA("post", "/api/v1/menu-imports/upload-signature");
  cover("POST", "/api/v1/menu-imports/upload-signature");
  if (importSignature.status === 200) {
    assert.equal(importSignature.body.folder, `plate-vista/${a.restaurant._id}/imports`);
  } else {
    assert.equal(importSignature.status, 503);
  }
  const aImportOfB = await asA("post", "/api/v1/menu-imports").send({ sources: [bSource] });
  cover("POST", "/api/v1/menu-imports");
  assert.equal(aImportOfB.status, 400);
  const aCurrentImport = await asA("get", "/api/v1/menu-imports/current");
  cover("GET", "/api/v1/menu-imports/current");
  assert.equal(aCurrentImport.status, 404);
  const aEditItem = await asA("patch", `/api/v1/menu-imports/current/items/${bDraft.items[0]._id}`).send({ priceCents: 1 });
  cover("PATCH", "/api/v1/menu-imports/current/items/:itemId");
  assert.equal(aEditItem.status, 404);
  const aEditCategory = await asA("patch", `/api/v1/menu-imports/current/categories/${bDraft.proposedCategories[0]._id}`).send({ station: "kitchen" });
  cover("PATCH", "/api/v1/menu-imports/current/categories/:categoryId");
  assert.equal(aEditCategory.status, 404);
  const aConfirm = await asA("post", "/api/v1/menu-imports/current/confirm");
  cover("POST", "/api/v1/menu-imports/current/confirm");
  assert.equal(aConfirm.status, 409);
  assert.equal(await MenuItem.countDocuments({ restaurantId: b.restaurant._id, title: "B's import" }), 0);
  const aDiscard = await asA("delete", "/api/v1/menu-imports/current");
  cover("DELETE", "/api/v1/menu-imports/current");
  assert.equal(aDiscard.status, 404);
  const bDraftNow = await ImportDraft.findOne({ _id: bDraft._id, restaurantId: b.restaurant._id });
  assert.equal(bDraftNow.status, "ready");
  assert.equal(bDraftNow.items[0].priceCents, 500);
  assert.equal(bDraftNow.proposedCategories[0].station, "bar");
  assert.equal(bDraftNow.proposedCategories[0].confirmed, false);

  const bTablesBefore = await Table.countDocuments({ restaurantId: b.restaurant._id });
  const createdTable = await asA("post", "/api/v1/table").send({
    tableNumber: 80,
    capacity: 2,
    restaurantId: String(b.restaurant._id),
  });
  cover("POST", "/api/v1/table");
  assert.equal(createdTable.status, 201);
  assert.equal(String(createdTable.body.restaurantId), String(a.restaurant._id));
  assert.ok(await Table.findOne({ _id: createdTable.body._id, restaurantId: a.restaurant._id }));
  assert.equal(await Table.countDocuments({ restaurantId: b.restaurant._id }), bTablesBefore);

  const bEmployeesBefore = await Employee.countDocuments({ restaurantId: b.restaurant._id });
  const createdEmployee = await asA("post", "/api/v1/employee").send({
    employee: `hire${tag}`,
    email: `hire-${tag}@example.com`,
    password: "supersecret1",
    position: "waiter",
    restaurantId: String(b.restaurant._id),
  });
  cover("POST", "/api/v1/employee");
  assert.equal(createdEmployee.status, 201);
  assert.equal(String(createdEmployee.body.restaurantId), String(a.restaurant._id));
  assert.ok(await Employee.findOne({ _id: createdEmployee.body._id, restaurantId: a.restaurant._id }));
  assert.equal(await Employee.countDocuments({ restaurantId: b.restaurant._id }), bEmployeesBefore);

  const sales = await asA("get", "/api/v1/statistics/sales");
  cover("GET", "/api/v1/statistics/sales");
  assert.equal(sales.status, 200);
  assert.equal(sales.body.totalCents, 2000);

  const byItem = await asA("get", "/api/v1/statistics/sales/menu-items");
  cover("GET", "/api/v1/statistics/sales/menu-items");
  assert.equal(byItem.status, 200);
  assert.equal(byItem.body.length, 1);
  assert.equal(byItem.body[0].menu_item, "Pizza");
  assert.equal(byItem.body[0].numSold, 2);
  assert.equal(JSON.stringify(byItem.body).includes(`Secret ${tag}`), false);

  // Neither bill is paid; payment stats count A's payments only (card-reader-receipt.test.js).
  const byMethod = await asA("get", "/api/v1/statistics/sales/payment-methods");
  cover("GET", "/api/v1/statistics/sales/payment-methods");
  assert.equal(byMethod.status, 200);
  assert.deepEqual(byMethod.body.map((row) => row.group), ["CASH", "CARD", "ONLINE"]);

  const byDate = await asA("get", "/api/v1/statistics/orders/by-date");
  cover("GET", "/api/v1/statistics/orders/by-date");
  assert.equal(byDate.status, 200);
  assert.equal(byDate.body.reduce((sum, row) => sum + row.ordersCount, 0), 1);

  const summary = await asA("get", "/api/v1/statistics/summary");
  cover("GET", "/api/v1/statistics/summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.body.ordersCount, 1);
  assert.equal(summary.body.totalCents, 2000);
  assert.equal(summary.body.topItem.menu_item, "Pizza");

  const byCategory = await asA("get", "/api/v1/statistics/sales/categories");
  cover("GET", "/api/v1/statistics/sales/categories");
  assert.equal(byCategory.status, 200);
  assert.equal(byCategory.body.reduce((sum, row) => sum + row.numSold, 0), 2);
  assert.equal(JSON.stringify(byCategory.body).includes(`Secret ${tag}`), false);

  const top = await asA("get", "/api/v1/statistics/customers/top");
  cover("GET", "/api/v1/statistics/customers/top");
  assert.equal(top.status, 200);
  assert.deepEqual(top.body.map((row) => row.user), [userA.username]);

  const ownOrders = await asA("get", `/api/v1/statistics/${userA._id}/orders`);
  cover("GET", "/api/v1/statistics/:id/orders");
  assert.equal(ownOrders.status, 200);
  assert.equal(ownOrders.body.length, 1);
  assert.equal(String(ownOrders.body[0].restaurantId), String(a.restaurant._id));
  const foreignOrders = await asA("get", `/api/v1/statistics/${userB._id}/orders`);
  assert.equal(foreignOrders.status, 404);

  const publishedMenu = await request(app).get(`/api/v1/r/${a.restaurant.slug}/menu-items`);
  assert.equal(publishedMenu.status, 200);
  assert.equal(publishedMenu.body.length, menuIds.size + 1);
  for (const item of publishedMenu.body) {
    for (const key of Object.keys(item)) {
      assert.equal(PUBLIC_MENU_KEYS.has(key), true, `public menu leaked ${key}`);
    }
    assert.equal(item.numSold, undefined);
    assert.equal(item.restaurantId, undefined);
  }
  assert.equal(publishedMenu.body.some((item) => item.title === `Hidden ${tag}`), false);
  assert.equal(publishedMenu.body.some((item) => String(item._id) === String(b.item._id)), false);
  assert.equal(publishedMenu.body.some((item) => item.title === `Secret ${tag}`), false);
  const unknownSlug = await request(app).get(`/api/v1/r/missing-${tag}/menu-items`);
  assert.equal(unknownSlug.status, 404);

  const missing = [
    ["get", `/api/v1/menu-items/${b.item._id}`, "GET /api/v1/menu-items/:id"],
    ["put", `/api/v1/menu-items/${b.item._id}`, "PUT /api/v1/menu-items/:id"],
    ["delete", `/api/v1/menu-items/${b.item._id}`, "DELETE /api/v1/menu-items/:id"],
    ["get", `/api/v1/table/${b.table._id}`, "GET /api/v1/table/:id"],
    ["put", `/api/v1/table/${b.table._id}`, "PUT /api/v1/table/:id"],
    ["delete", `/api/v1/table/${b.table._id}`, "DELETE /api/v1/table/:id"],
    ["post", `/api/v1/table/${b.table._id}/qr`, "POST /api/v1/table/:id/qr"],
    ["get", `/api/v1/employee/${b.employee._id}`, "GET /api/v1/employee/:id"],
    ["put", `/api/v1/employee/${b.employee._id}`, "PUT /api/v1/employee/:id"],
    ["delete", `/api/v1/employee/${b.employee._id}`, "DELETE /api/v1/employee/:id"],
    ["get", `/api/v1/orders/${orderB.order._id}`, "GET /api/v1/orders/:id"],
    ["get", `/api/v1/sessions/${orderB.order.sessionId}/bill`, "GET /api/v1/sessions/:id/bill"],
    ["get", `/api/v1/sessions/${orderB.order.sessionId}/receipt-token`, "GET /api/v1/sessions/:id/receipt-token"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/close`, "POST /api/v1/sessions/:id/close"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/payments`, "POST /api/v1/sessions/:id/payments"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/refunds`, "POST /api/v1/sessions/:id/refunds"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/refunds/${bRefund._id}/retry`, "POST /api/v1/sessions/:id/refunds/:refundId/retry"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/online-payment`, "POST /api/v1/sessions/:id/online-payment"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/online-payment/cancel`, "POST /api/v1/sessions/:id/online-payment/cancel"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/card-reader-payment`, "POST /api/v1/sessions/:id/card-reader-payment"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/card-reader-payment/test-card`, "POST /api/v1/sessions/:id/card-reader-payment/test-card"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/card-reader-payment/retry`, "POST /api/v1/sessions/:id/card-reader-payment/retry"],
    ["post", `/api/v1/sessions/${orderB.order.sessionId}/card-reader-payment/cancel`, "POST /api/v1/sessions/:id/card-reader-payment/cancel"],
  ];
  for (const [method, url, pattern] of missing) {
    const res = await asA(method, url).send({ inStock: false, capacity: 2, position: "kitchen" });
    cover(pattern.split(" ")[0], pattern.split(" ").slice(1).join(" "));
    assert.equal(res.status, 404, pattern);
  }
  // Only guests read it, so it is a guest of this restaurant who tries.
  const guestOfA = generateTableToken({ restaurantId: a.restaurant._id, tableId: a.table._id, sessionId: orderA.order.sessionId });
  const foreignCheckout = await request(app)
    .get(`/api/v1/sessions/${orderB.order.sessionId}/online-payment`)
    .set("Authorization", `Bearer ${guestOfA}`);
  cover("GET", "/api/v1/sessions/:id/online-payment");
  assert.equal(foreignCheckout.status, 404);
  const stillOpen = await TableSession.findOne({
    _id: orderB.order.sessionId,
    restaurantId: b.restaurant._id,
  });
  assert.equal(stillOpen.status, "open");

  for (const [method, url, pattern] of [
    ["post", "/api/v1/orders", "POST /api/v1/orders"],
    ["put", `/api/v1/orders/${orderB.order._id}`, "PUT /api/v1/orders/:id"],
    ["put", `/api/v1/orders/${orderB.order._id}/status`, "PUT /api/v1/orders/:id/status"],
    ["delete", `/api/v1/orders/${orderB.order._id}`, "DELETE /api/v1/orders/:id"],
  ]) {
    const res = await asA(method, url).send({
      restaurantId: String(b.restaurant._id),
      status: "served",
    });
    cover(pattern.split(" ")[0], pattern.split(" ").slice(1).join(" "));
    assert.equal(res.status, 405, pattern);
  }
  assert.equal(
    (await Order.findOne({ _id: orderB.order._id, restaurantId: b.restaurant._id })).status,
    "pending"
  );

  const who = await asA("get", "/api/v1/auth/user");
  cover("GET", "/api/v1/auth/user");
  assert.equal(who.status, 200);
  assert.equal(who.body.user.restaurantId, String(a.restaurant._id));

  const ticket = await asA("post", "/api/v1/ws-ticket").send({ restaurantId: String(b.restaurant._id) });
  cover("POST", "/api/v1/ws-ticket");
  assert.equal(ticket.status, 200);
  assert.equal(jwt.verify(ticket.body.ticket, process.env.JWT_SECRET).restaurantId, String(a.restaurant._id));

  // Customer accounts are global: a restaurant admin must not read, edit or
  // delete them (anyone can register a restaurant and become its owner).
  const readUser = await asA("get", `/api/v1/users/${userA._id}`);
  cover("GET", "/api/v1/users/:id");
  assert.equal(readUser.status, 403);

  const renamed = await asA("put", `/api/v1/users/${userA._id}`).send({
    username: `renamed${tag}`,
    password: "takenover123",
  });
  cover("PUT", "/api/v1/users/:id");
  assert.equal(renamed.status, 403);
  assert.notEqual((await User.findById(userA._id)).username, `renamed${tag}`);

  const removed = await asA("delete", `/api/v1/users/${userA._id}`);
  cover("DELETE", "/api/v1/users/:id");
  assert.equal(removed.status, 403);
  assert.ok(await User.findById(userA._id));
  assert.ok(await Employee.findOne({ _id: b.employee._id, restaurantId: b.restaurant._id }));

  const board = await asA("get", "/api/v1/staff/board");
  cover("GET", "/api/v1/staff/board");
  assert.equal(board.status, 200);
  assert.equal(JSON.stringify(board.body).includes(String(orderB.order._id)), false);
  assert.equal(board.body.orders.every((order) => String(order.restaurantId) === String(a.restaurant._id)), true);

  const guestJwt = generateTableToken({
    restaurantId: a.restaurant._id,
    tableId: a.table._id,
    sessionId: orderA.order.sessionId,
  });
  const guestTicket = await request(app)
    .post("/api/v1/ws-ticket")
    .set("Authorization", `Bearer ${guestJwt}`);
  const staffSocket = await openSocket(`ticket=${encodeURIComponent(ticket.body.ticket)}`);
  const guestSocket = await openSocket(`ticket=${encodeURIComponent(guestTicket.body.ticket)}`);
  const staffB = await connect(b.token);
  const bOrderId = orderB.order._id;

  for (const [socket, type, payload] of [
    [staffSocket, "order.update", { orderId: bOrderId, items: itemsOf(a.item, 1) }],
    [staffSocket, "order.status", { orderId: bOrderId, status: "accepted" }],
    [staffSocket, "order.cancel", { orderId: bOrderId, reason: "no" }],
    [guestSocket, "order.update", { orderId: bOrderId, items: itemsOf(a.item, 1) }],
    [guestSocket, "order.status", { orderId: bOrderId, status: "accepted" }],
    [guestSocket, "order.cancel", { orderId: bOrderId, reason: "no" }],
    [staffSocket, "order.create", { clientOrderId: randomUUID(), tableId: String(b.table._id), items: itemsOf(a.item) }],
    [staffSocket, "order.create", { clientOrderId: randomUUID(), sessionId: String(orderB.order.sessionId), items: itemsOf(a.item) }],
  ]) {
    const ack = await ask(socket, type, payload);
    assert.equal(ack.ok, false, type);
    assert.equal(ack.error.code, "NOT_FOUND", type);
  }

  const staffMark = staffSocket.messages.length;
  const guestMark = guestSocket.messages.length;
  await changeStatus(staffCtx(b), { orderId: bOrderId, status: "accepted" });
  await waitFor(
    staffB.messages,
    (message) => message.event === "order.statusChanged" && message.data?.orderId === bOrderId
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const leaked = [
    ...staffSocket.messages.slice(staffMark),
    ...guestSocket.messages.slice(guestMark),
  ];
  assert.equal(leaked.some((message) => JSON.stringify(message).includes(bOrderId)), false);

  staffSocket.ws.close();
  guestSocket.ws.close();
  staffB.ws.close();

  assert.deepEqual([...exercised].sort(), [...AUTHENTICATED_ROUTES].sort());
});

test("authenticated routes are listed in the cross-tenant coverage table", () => {
  const live = collectAuthenticatedRoutes(app);
  const expected = [...AUTHENTICATED_ROUTES].sort();
  assert.deepEqual(live, expected);
});
