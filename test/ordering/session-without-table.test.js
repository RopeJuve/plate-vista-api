process.env.JWT_SECRET = "test-secret-session-without-table";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import Payment from "../../src/modules/payments/payment.model.js";
import { signing } from "../../src/modules/payments/signing.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { setFiskalyClient, setupTse } from "../../src/modules/tse/tse.service.js";
import { signPayment } from "../../src/modules/tse/signing.service.js";
import { signOrder } from "../../src/modules/ordering/order.signing.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";
import { createFakeStripe } from "../support/fakeStripe.js";

// A Pickup is a session without a table (ADR-0010), entered by staff and paid
// before it is worked (#155; counter-pickup.test.js covers that part).

const WEBHOOK_SECRET = "whsec_session_without_table_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_session_without_table",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: "https://guest.example.com",
  STRIPE_APPLICATION_FEE_BPS: "0",
};

const LEGAL = {
  legalName: "Pizza Eck GmbH",
  address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin", country: "DE" },
  taxNumber: "27/123/45678",
};

let replset;
let app;
let request;
let server;
let sockets;
let port;
let stripe;
let fiskaly;
let fiskalyDown = false;
const realRequestSigning = signing.requestSigning;

const waitFor = async (messages, predicate, timeout = 3000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out; messages=${JSON.stringify(messages)}`);
};

const connect = (token) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    const messages = [];
    ws.on("message", (buf) => messages.push(JSON.parse(buf.toString())));
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        event: async (name, match = () => true) =>
          (await waitFor(messages, (message) => message.event === name && match(message.data))).data,
        ask: async (type, payload) => {
          const requestId = randomUUID();
          ws.send(JSON.stringify({ type, requestId, payload }));
          return waitFor(messages, (message) => message.type === "ack" && message.requestId === requestId);
        },
      })
    );
  });

// A restaurant that can take every kind of payment, with table 4, a pizza
// (10.00 €, kitchen) and a beer (4.50 €, bar), and a staff screen connected.
const place = async () => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({
    name: `R${suffix}`,
    slug: `r-${suffix}`,
    legal: LEGAL,
    pickupEnabled: true,
    payoutAccount: { stripeAccountId: `acct_${suffix}`, chargesEnabled: true, detailsSubmitted: true },
  });
  const restaurantId = restaurant._id;
  await setupTse(restaurantId);
  const owner = await Employee.create({
    restaurantId,
    employee: `owner-${suffix}`,
    email: `owner-${suffix}@example.com`,
    password: "x".repeat(60),
    position: "owner",
    role: "owner",
  });
  const table = await Table.create({ restaurantId, tableNumber: 4, capacity: 4 });
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", position: 1 });
  const drinks = await Category.create({ restaurantId, name: "drinks", station: "bar", position: 2 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: drinks._id, inStock: true });
  const token = generateToken(owner);
  const staff = await connect(token);
  const api = (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
  const orderOn = (where) =>
    staff.ask("order.create", {
      clientOrderId: randomUUID(),
      items: [{ productId: String(pizza._id), quantity: 1 }, { productId: String(beer._id), quantity: 1 }],
      ...where,
    });
  return {
    restaurant,
    table,
    token,
    staff,
    api,
    orderOn,
    board: async () => (await api("get", "/staff/board")).body,
    openPickup: async () =>
      String((await TableSession.create({ restaurantId, kind: "pickup", code: "PICK" }))._id),
    // A Pickup with a pizza and a beer on its Bill (14.50 €).
    pickup: async () => {
      const ack = await orderOn({ pickup: {} });
      assert.equal(ack.ok, true, JSON.stringify(ack));
      return { sessionId: ack.data.order.sessionId, order: ack.data.order };
    },
  };
};

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  await Promise.all([Payment.init(), TableSession.init()]);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  sockets = attachWebSocket(server);
}, { timeout: 180000 });

test.beforeEach(() => {
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  fiskaly = createFakeFiskaly();
  const down = () =>
    new Response(JSON.stringify({ status_code: 503, code: "E_UNAVAILABLE", message: "fiskaly is down" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  const fetch = (...args) => (fiskalyDown ? down() : fiskaly.fetch(...args));
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch }));
  // The tests sign by hand.
  signing.requestSigning = async () => {};
});

test.afterEach(() => {
  fiskalyDown = false;
  for (const name of Object.keys(STRIPE_ENV)) delete process.env[name];
  setStripeClient(null);
  setFiskalyClient(null);
  signing.requestSigning = realRequestSigning;
});

test.after(async () => {
  for (const client of sockets?.clients || []) client.terminate();
  if (sockets) await new Promise((resolve) => sockets.close(() => resolve()));
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  await disconnectDatabase();
  await replset?.stop();
});

test("two sessions without a table are open in one restaurant at once, next to a table's", async () => {
  const p = await place();
  const first = await p.openPickup();
  const second = await p.openPickup();
  const seated = await p.orderOn({ tableId: String(p.table._id) });
  assert.equal(seated.ok, true, JSON.stringify(seated));

  const board = await p.board();
  const shown = Object.fromEntries(
    board.sessions.map(({ _id, kind, tableId, tableNumber, status }) => [_id, { kind, tableId, tableNumber, status }])
  );
  assert.deepEqual(shown, {
    [first]: { kind: "pickup", tableId: null, tableNumber: null, status: "open" },
    [second]: { kind: "pickup", tableId: null, tableNumber: null, status: "open" },
    [seated.data.order.sessionId]: {
      kind: "table",
      tableId: String(p.table._id),
      tableNumber: 4,
      status: "open",
    },
  });
  const opened = await p.staff.event("session.opened");
  assert.equal(opened.session.kind, "table");
});

test("guests and staff opening the same table at the same moment share one session", async () => {
  const p = await place();
  await p.openPickup();
  const scan = () => request(app).post(`/api/v1/auth/table/${p.table.qrCode}`).send({});
  const [scans, orders] = await Promise.all([
    Promise.all([scan(), scan(), scan()]),
    Promise.all([p.orderOn({ tableId: String(p.table._id) }), p.orderOn({ tableId: String(p.table._id) })]),
  ]);

  const seated = (await p.board()).sessions.filter((session) => session.kind === "table");
  assert.equal(seated.length, 1);
  for (const ack of orders) {
    assert.equal(ack.ok, true, JSON.stringify(ack));
    assert.equal(ack.data.order.sessionId, seated[0]._id);
  }
  // A scan that comes second needs the join code; none may open its own session.
  for (const res of scans) {
    if (res.status === 200) assert.equal(res.body.sessionId, seated[0]._id);
    else assert.equal(res.status, 403, JSON.stringify(res.body));
  }
});

test("a session has a table exactly when its kind is table", async () => {
  const p = await place();
  const base = { restaurantId: p.restaurant._id, code: "CODE" };
  await assert.rejects(TableSession.create(base), /tableId/);
  await assert.rejects(TableSession.create({ ...base, kind: "pickup", tableId: p.table._id }), /tableId/);
});

test("a bill without a table is paid, worked, signed, receipted and closed like a table's", async () => {
  const p = await place();
  const seated = await p.orderOn({ tableId: String(p.table._id) });
  const { sessionId, order } = await p.pickup();
  const mine = (data) => data.sessionId === sessionId;

  assert.equal(order.tableId, null);
  const bill = await p.api("get", `/sessions/${sessionId}/bill`);
  assert.equal(bill.status, 200);
  assert.equal(bill.body.session.kind, "pickup");
  assert.equal(bill.body.totalCents, 1450);

  const paid = await p.api("post", `/sessions/${sessionId}/payments`, {
    method: "CASH",
    clientPaymentId: randomUUID(),
    expectedTotalCents: 1450,
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  await p.staff.event("bill.paid", mine);
  const created = await p.staff.event("order.created", (data) => data.order.sessionId === sessionId);
  assert.equal(created.order.tableId, null);
  for (const status of ["accepted", "preparing", "ready", "served"]) {
    const moved = await p.staff.ask("order.status", { orderId: order._id, status });
    assert.equal(moved.ok, true, JSON.stringify(moved));
  }
  await signOrder(order._id);
  await signPayment(paid.body.id);

  const receipt = await request(app).get(`/api/v1/receipts/${paid.body.receiptToken}`);
  assert.equal(receipt.status, 200);
  assert.equal("tableNumber" in receipt.body, false);
  assert.equal(receipt.body.totalCents, 1450);
  assert.equal(receipt.body.signature.status, "SIGNED");
  assert.ok(receipt.body.receiptNumber > 0);

  const closed = await p.api("post", `/sessions/${sessionId}/close`, {});
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.status, "closed");
  assert.equal(closed.body.tableId, null);
  assert.deepEqual(await p.staff.event("session.closed", mine), { sessionId, tableId: null });

  // The table next to it is still seated.
  const board = await p.board();
  assert.deepEqual(board.sessions.map((session) => session._id), [seated.data.order.sessionId]);
  assert.equal(board.tables[0].status, "occupied");
  const [recent] = board.recentlyClosed;
  assert.equal(recent._id, sessionId);
  assert.equal(recent.kind, "pickup");
  assert.equal(recent.tableNumber, null);
});

test("failed signatures of a bill without a table are listed with no table number", async () => {
  const p = await place();
  const { sessionId, order } = await p.pickup();
  const seated = await p.orderOn({ tableId: String(p.table._id) });
  const paid = await p.api("post", `/sessions/${sessionId}/payments`, {
    method: "CARD_TERMINAL",
    clientPaymentId: randomUUID(),
    expectedTotalCents: 1450,
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  fiskalyDown = true;
  await signOrder(order._id);
  await signOrder(seated.data.order._id);
  await signPayment(paid.body.id);
  fiskalyDown = false;

  const failed = await p.api("get", "/tse/failed");
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  const numbers = Object.fromEntries(failed.body.items.map((item) => [item.id, item.tableNumber]));
  assert.deepEqual(numbers, { [order._id]: null, [seated.data.order._id]: 4, [paid.body.id]: null });
});

const deliver = (p, type, object) => {
  const { body, signature } = stripe.signedEvent(
    {
      id: `evt_${randomUUID()}`,
      object: "event",
      type,
      account: p.restaurant.payoutAccount.stripeAccountId,
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object },
    },
    WEBHOOK_SECRET
  );
  return request(app)
    .post("/api/v1/webhooks/stripe")
    .set("Content-Type", "application/json")
    .set("Stripe-Signature", signature)
    .send(body);
};

test("a card reader taking a bill without a table is busy with no table number, and a decline says so too", async () => {
  const p = await place();
  const { sessionId } = await p.pickup();
  const seated = await p.orderOn({ tableId: String(p.table._id) });
  const reader = await p.api("post", "/restaurant/card-readers/simulated", { name: "Bar" });
  assert.equal(reader.status, 201, JSON.stringify(reader.body));
  const start = (id) =>
    p.api("post", `/sessions/${id}/card-reader-payment`, { readerId: reader.body.id, expectedTotalCents: 1450 });

  const started = await start(sessionId);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const busy = await start(seated.data.order.sessionId);
  assert.equal(busy.body.code, "CARD_READER_BUSY");
  assert.deepEqual(busy.body.details, { tableNumber: null, kind: "pickup", pickupNumber: null, guestName: null });
  const bill = await p.api("get", `/sessions/${sessionId}/bill`);
  assert.deepEqual(bill.body.cardReader.readers[0].busyWith, { sessionId, tableNumber: null, kind: "pickup", pickupNumber: null, guestName: null });

  const tapped = await p.api("post", `/sessions/${sessionId}/card-reader-payment/test-card`, { card: "INSUFFICIENT_FUNDS" });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.body));
  const paymentIntentId = stripe.calls.filter(([op]) => op === "terminal.readers.processPaymentIntent").at(-1)[2].payment_intent;
  assert.equal((await deliver(p, "payment_intent.payment_failed", stripe.paymentIntent(paymentIntentId))).status, 200);
  const failed = await p.staff.event("bill.paymentFailed");
  assert.equal(failed.sessionId, sessionId);
  assert.equal(failed.tableNumber, null);
});

test("a bill without a table cannot be paid through the table's online payment; it stays open", async () => {
  const p = await place();
  const { sessionId } = await p.pickup();
  const seated = await p.orderOn({ tableId: String(p.table._id) });
  const billOf = async (id) => (await p.api("get", `/sessions/${id}/bill`)).body;

  assert.equal((await billOf(seated.data.order.sessionId)).canPayOnline, true);
  assert.equal((await billOf(sessionId)).canPayOnline, false);
  const started = await p.api("post", `/sessions/${sessionId}/online-payment`);
  assert.equal(started.status, 409, JSON.stringify(started.body));
  assert.equal(started.body.code, "ONLINE_PAYMENT_UNAVAILABLE");
  assert.equal((await billOf(sessionId)).session.status, "open");
  assert.equal(stripe.checkoutSessionsCreated(), 0);
});

test("a Late Payment for a bill without a table is refunded and listed with no table number", async () => {
  const p = await place();
  const { sessionId } = await p.pickup();
  stripe.addPaidIntent("pi_cs_test_no_table", { stripeAccount: p.restaurant.payoutAccount.stripeAccountId, amount: 1450 });
  const delivered = await deliver(p, "checkout.session.completed", {
    id: "cs_test_no_table",
    object: "checkout.session",
    mode: "payment",
    status: "complete",
    payment_status: "paid",
    payment_intent: "pi_cs_test_no_table",
    amount_total: 1450,
    currency: "eur",
    metadata: { restaurantId: String(p.restaurant._id), sessionId, amountCents: "1450" },
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(stripe.refundsCreated(), 1);

  const listed = await p.api("get", "/restaurant/online-payment-refunds");
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].sessionId, sessionId);
  assert.equal(listed.body.items[0].tableNumber, null);
  const refunded = await p.staff.event("online_payment.refunded");
  assert.equal(refunded.refund.tableNumber, null);
});
