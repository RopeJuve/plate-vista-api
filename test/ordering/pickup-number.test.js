process.env.JWT_SECRET = "test-secret-pickup-number";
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
import { createCardReaderExpirySweep } from "../../src/jobs/cardReaderExpirySweep.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { setFiskalyClient, setupTse } from "../../src/modules/tse/tse.service.js";
import { signPayment } from "../../src/modules/tse/signing.service.js";
import { signOrder } from "../../src/modules/ordering/order.signing.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";
import { createFakeStripe } from "../support/fakeStripe.js";

// Wherever a table's number says which bill something belongs to, a Pickup shows
// its Pickup Number, and a Pickup can be paid on a Card Reader (#156). Everything
// goes over HTTP and the WebSocket.

const WEBHOOK_SECRET = "whsec_pickup_number_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_pickup_number",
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
        messages,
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
    bill: async (sessionId) => (await api("get", `/sessions/${sessionId}/bill`)).body,
    pizza,
    beer,
    pay: (sessionId, body = {}) =>
      api("post", `/sessions/${sessionId}/payments`, {
        method: "CASH",
        clientPaymentId: randomUUID(),
        expectedTotalCents: 1450,
        ...body,
      }),
    // Orders a pizza and a beer (14.50 €): for a Pickup, still held, or at table 4.
    order: async (where) => {
      const ack = await orderOn(where);
      assert.equal(ack.ok, true, JSON.stringify(ack));
      return ack.data.order;
    },
    pickup: { pickup: { guestName: "Ada" } },
    atTable: { tableId: String(table._id) },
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


const TABLE_4 = { tableNumber: 4, kind: "table", pickupNumber: null };
const PICKUP_1 = { tableNumber: null, kind: "pickup", pickupNumber: 1 };
const UNPAID_PICKUP = { tableNumber: null, kind: "pickup", pickupNumber: null, guestName: "Ada" };

test("a Pickup's receipt shows its Pickup Number next to the Receipt Number, and no table", async () => {
  const p = await place();
  const receiptOf = async (where) => {
    const paid = await p.pay((await p.order(where)).sessionId);
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    await signPayment(paid.body.id);
    return (await request(app).get(`/api/v1/receipts/${paid.body.receiptToken}`)).body;
  };
  // Table 4's payment is signed first, so the two numbers differ.
  const table = await receiptOf(p.atTable);
  assert.deepEqual([table.kind, table.tableNumber, table.pickupNumber], ["table", 4, null]);

  const pickup = await receiptOf(p.pickup);
  assert.equal(pickup.kind, "pickup");
  assert.equal(pickup.pickupNumber, 1);
  assert.equal("tableNumber" in pickup, false);
  assert.equal(typeof pickup.receiptNumber, "number");
  assert.notEqual(pickup.receiptNumber, pickup.pickupNumber);
  // A receipt is public to whoever has its link: no name on it.
  assert.equal(JSON.stringify(pickup).includes("Ada"), false);
});

test("order history names each order's Pickup, one by one and in the list; an unpaid one is in neither", async () => {
  const p = await place();
  const seated = await p.order(p.atTable);
  const order = await p.order(p.pickup);
  assert.equal((await p.pay(order.sessionId)).status, 201);
  const unpaid = await p.order(p.pickup);

  const history = await p.api("get", "/orders");
  assert.deepEqual(
    history.body.orders.map(({ _id, tableId, kind, pickupNumber }) => ({ _id, tableId, kind, pickupNumber })),
    [
      { _id: order._id, tableId: null, kind: "pickup", pickupNumber: 1 },
      { _id: seated._id, tableId: String(p.table._id), kind: "table", pickupNumber: null },
    ]
  );
  for (const listed of history.body.orders) {
    assert.deepEqual((await p.api("get", `/orders/${listed._id}`)).body, listed);
  }
  assert.equal((await p.api("get", `/orders/${unpaid._id}`)).status, 404);
});

test("failed signatures say which Pickup they are for", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  const seated = await p.order(p.atTable);
  const paid = await p.pay(order.sessionId);
  fiskalyDown = true;
  await signOrder(order._id);
  await signOrder(seated._id);
  await signPayment(paid.body.id);
  fiskalyDown = false;

  const { items } = (await p.api("get", "/tse/failed")).body;
  const shown = Object.fromEntries(
    items.map(({ id, kind, tableNumber, billKind, pickupNumber }) => [id, { kind, tableNumber, billKind, pickupNumber }])
  );
  assert.deepEqual(shown, {
    [order._id]: { kind: "ORDER", tableNumber: null, billKind: "pickup", pickupNumber: 1 },
    [paid.body.id]: { kind: "PAYMENT", tableNumber: null, billKind: "pickup", pickupNumber: 1 },
    [seated._id]: { kind: "ORDER", tableNumber: 4, billKind: "table", pickupNumber: null },
  });
});

test("a refunded Late Payment says which Pickup it was for, live and in the list, paid or not", async () => {
  const p = await place();
  const payLate = (sessionId, id) => {
    stripe.addPaidIntent(`pi_${id}`, { stripeAccount: p.restaurant.payoutAccount.stripeAccountId, amount: 1450 });
    return deliver(p, "checkout.session.completed", {
      id,
      object: "checkout.session",
      mode: "payment",
      status: "complete",
      payment_status: "paid",
      payment_intent: `pi_${id}`,
      amount_total: 1450,
      currency: "eur",
      metadata: { restaurantId: String(p.restaurant._id), sessionId, amountCents: "1450" },
    });
  };
  const { sessionId } = await p.order(p.pickup);
  assert.equal((await payLate(sessionId, "cs_test_unpaid")).status, 200);
  assert.equal((await p.pay(sessionId)).status, 201);
  assert.equal((await payLate(sessionId, "cs_test_paid")).status, 200);
  const seated = await p.order(p.atTable);
  assert.equal((await payLate(seated.sessionId, "cs_test_table")).status, 200);

  const label = ({ tableNumber, kind, pickupNumber, guestName }) => ({ tableNumber, kind, pickupNumber, guestName });
  const { refund: early } = await p.staff.event("online_payment.refunded", ({ refund }) => refund.reason === "BILL_NOT_FROZEN");
  assert.deepEqual(label(early), UNPAID_PICKUP);
  const { refund: late } = await p.staff.event("online_payment.refunded", ({ refund }) => refund.reason === "BILL_ALREADY_PAID");
  assert.deepEqual(label(late), { ...PICKUP_1, guestName: "Ada" });
  const { items } = (await p.api("get", "/restaurant/online-payment-refunds")).body;
  // The list knows the number of a Pickup that was paid after the refund.
  assert.deepEqual(items.map(label), [
    { ...TABLE_4, guestName: null },
    { ...PICKUP_1, guestName: "Ada" },
    { ...PICKUP_1, guestName: "Ada" },
  ]);
});

const addReader = async (p, name = "Bar") => {
  const added = await p.api("post", "/restaurant/card-readers/simulated", { name });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  return added.body.id;
};
const send = (p, sessionId, readerId, expectedTotalCents = 1450) =>
  p.api("post", `/sessions/${sessionId}/card-reader-payment`, { readerId, expectedTotalCents });
const retry = (p, sessionId, expectedTotalCents = 1450) =>
  p.api("post", `/sessions/${sessionId}/card-reader-payment/retry`, { expectedTotalCents });
const cancel = (p, sessionId) => p.api("post", `/sessions/${sessionId}/card-reader-payment/cancel`);
const lastPaymentIntentId = () =>
  stripe.calls.filter(([op]) => op === "terminal.readers.processPaymentIntent").at(-1)[2].payment_intent;

// Taps a card on the reader the bill waits on, and returns the webhook Stripe
// sends for it, ready to be delivered.
const tap = async (p, sessionId, card) => {
  const tapped = await p.api("post", `/sessions/${sessionId}/card-reader-payment/test-card`, { card });
  assert.equal(tapped.status, 200, JSON.stringify(tapped.body));
  const id = lastPaymentIntentId();
  const type = card === "APPROVED" ? "payment_intent.amount_capturable_updated" : "payment_intent.payment_failed";
  const object = stripe.paymentIntent(id);
  return async () => {
    const delivered = await deliver(p, type, object);
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  };
};
const ok = (res) => assert.equal(res.status, 200, JSON.stringify(res.body));

test("a Card Reader taking a Pickup's payment, and its failure notice, say which Pickup", async () => {
  const p = await place();
  const readerId = await addReader(p);
  const { sessionId } = await p.order(p.pickup);
  const seated = await p.order(p.atTable);
  ok(await send(p, sessionId, readerId));

  const busyWith = { sessionId, ...UNPAID_PICKUP };
  assert.deepEqual((await p.bill(sessionId)).cardReader.readers[0].busyWith, busyWith);
  assert.deepEqual((await p.api("get", "/restaurant/card-readers")).body.items[0].busyWith, busyWith);
  const busy = await send(p, seated.sessionId, readerId);
  assert.deepEqual([busy.status, busy.body], [409, {
    code: "CARD_READER_BUSY",
    message: "The card reader is taking another bill's payment.",
    details: UNPAID_PICKUP,
  }]);
  const removed = await p.api("delete", `/restaurant/card-readers/${readerId}`);
  assert.deepEqual([removed.status, removed.body.details], [409, UNPAID_PICKUP]);

  await (await tap(p, sessionId, "DECLINED"))();
  const failed = await p.staff.event("bill.paymentFailed");
  const { tableNumber, kind, pickupNumber, guestName } = failed;
  assert.equal(failed.sessionId, sessionId);
  assert.deepEqual({ tableNumber, kind, pickupNumber, guestName }, UNPAID_PICKUP);
});

const events = (p, sessionId, orderId) =>
  p.staff.messages
    .filter(({ type, data }) =>
      type === "event" &&
      ([data.sessionId, data.session?._id, data.order?.sessionId].includes(sessionId) || data.orderId === orderId))
    .map((message) => message.event);
// Longer than any event takes to arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

// No number, no ticket and no sale; the bill is open and can still be paid.
const assertStillHeld = async (p, order) => {
  await settle();
  const names = events(p, order.sessionId, order._id);
  for (const name of ["order.created", "pickup.updated", "bill.paid"]) assert.equal(names.includes(name), false, name);
  const board = await p.board();
  assert.deepEqual(board.orders, []);
  const session = board.sessions.find(({ _id }) => _id === order.sessionId);
  assert.equal(session.pickupNumber, null);
  assert.deepEqual(session.heldOrder, order);
  assert.equal((await p.api("get", "/orders")).body.total, 0);
};
const assertOpen = async (p, sessionId) => {
  const bill = await p.bill(sessionId);
  assert.equal(bill.session.status, "open");
  assert.equal(bill.freeze, null);
  assert.equal(bill.payment, null);
};

const assertReleasedOnce = async (p, order, { totalCents = 1450 } = {}) => {
  await settle();
  const names = events(p, order.sessionId, order._id);
  assert.deepEqual(names.slice(-3), ["pickup.updated", "order.created", "bill.paid"]);
  for (const name of ["order.created", "bill.paid"]) assert.equal(names.filter((other) => other === name).length, 1, name);
  const board = await p.board();
  assert.deepEqual(board.orders.map(({ _id, held }) => ({ _id, held })), [{ _id: order._id, held: false }]);
  const [session] = board.sessions;
  assert.equal(session.pickupNumber, 1);
  assert.equal(session.heldOrder, null);
  assert.equal(session.payment.method, "CARD_READER");
  assert.equal(session.payment.amountCents, totalCents);
  assert.equal(stripe.captures(), 1);
};

test("a Pickup paid on a Card Reader is released by the captured payment only, once", async () => {
  const p = await place();
  const readerId = await addReader(p);
  const order = await p.order(p.pickup);
  const { sessionId } = order;
  const started = await send(p, sessionId, readerId);
  ok(started);
  assert.equal(started.body.status, "IN_PROGRESS");
  const frozen = await p.staff.event("bill.frozen");
  assert.deepEqual([frozen.sessionId, frozen.kind, frozen.totalCents], [sessionId, "CARD_READER", 1450]);
  await assertStillHeld(p, order);

  const webhook = await tap(p, sessionId, "APPROVED");
  // Authorized is not captured yet.
  await assertStillHeld(p, order);
  // Stripe may send it several times, also at the same moment.
  await Promise.all([webhook(), webhook(), webhook()]);
  await webhook();
  await assertReleasedOnce(p, order);

  // Stations work it, and the next Pickup gets the next number.
  for (const status of ["accepted", "preparing", "ready", "served"]) {
    assert.equal((await p.staff.ask("order.status", { orderId: order._id, status })).ok, true);
  }
  await p.staff.event("session.closed", (data) => data.sessionId === sessionId);
  const next = await p.order(p.pickup);
  assert.equal((await p.pay(next.sessionId)).body.pickupNumber, 2);
});

test("a captured payment and a receipt poll racing its webhook release a Pickup once", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, await addReader(p)));
  const webhook = await tap(p, order.sessionId, "APPROVED");
  const poll = () => p.api("get", `/sessions/${order.sessionId}/receipt-token`);
  await Promise.all([webhook(), poll(), webhook(), poll()]);
  await assertReleasedOnce(p, order);
});

test("a declined card leaves a Pickup held; Retry on the same reader pays and releases it", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  const started = await send(p, order.sessionId, await addReader(p));
  ok(started);
  await (await tap(p, order.sessionId, "INSUFFICIENT_FUNDS"))();
  assert.equal((await p.staff.event("bill.unfrozen")).reason, "FAILED");
  await assertStillHeld(p, order);
  await assertOpen(p, order.sessionId);
  const { cardReaderPayment } = await p.bill(order.sessionId);
  assert.deepEqual([cardReaderPayment.status, cardReaderPayment.failure.reason], ["FAILED", "INSUFFICIENT_FUNDS"]);

  const again = await retry(p, order.sessionId);
  ok(again);
  assert.equal(again.body.id, started.body.id);
  await assertStillHeld(p, order);
  await (await tap(p, order.sessionId, "APPROVED"))();
  await assertReleasedOnce(p, order);
});

test("after a decline a Pickup can be changed; Retry then needs, and takes, the new total", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, await addReader(p)));
  await (await tap(p, order.sessionId, "DECLINED"))();
  const edited = await p.staff.ask("order.update", {
    orderId: order._id,
    items: [{ productId: String(p.beer._id), quantity: 1 }],
  });
  assert.equal(edited.ok, true, JSON.stringify(edited));

  const old = await retry(p, order.sessionId);
  assert.deepEqual([old.status, old.body.code, old.body.details], [409, "BILL_CHANGED", { totalCents: 450 }]);
  ok(await retry(p, order.sessionId, 450));
  await (await tap(p, order.sessionId, "APPROVED"))();
  await assertReleasedOnce(p, order, { totalCents: 450 });
});

test("cancelling the Card Reader payment leaves a Pickup held, to be paid in cash or sent again", async () => {
  const p = await place();
  const readerId = await addReader(p);
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, readerId));
  assert.deepEqual((await cancel(p, order.sessionId)).body, { status: "open" });
  assert.equal((await p.staff.event("bill.unfrozen")).reason, "CANCELLED");
  assert.equal(stripe.paymentIntent(lastPaymentIntentId()).status, "canceled");
  await assertStillHeld(p, order);
  await assertOpen(p, order.sessionId);
  assert.equal((await p.bill(order.sessionId)).cardReaderPayment, null);

  ok(await send(p, order.sessionId, readerId));
  await (await tap(p, order.sessionId, "APPROVED"))();
  await assertReleasedOnce(p, order);
  const late = await cancel(p, order.sessionId);
  assert.deepEqual([late.status, late.body.code], [409, "BILL_PAID"]);
});

test("a Card Reader payment that expires leaves a Pickup held, and it can still be paid", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  const started = await send(p, order.sessionId, await addReader(p));
  ok(started);
  await createCardReaderExpirySweep({ now: () => new Date(Date.parse(started.body.expiresAt) + 1) }).runOnce();
  assert.equal((await p.staff.event("bill.unfrozen")).reason, "EXPIRED");
  await assertStillHeld(p, order);
  await assertOpen(p, order.sessionId);
  assert.equal((await p.pay(order.sessionId)).body.pickupNumber, 1);
});

test("an authorized card is captured at expiry when its webhook never came, and releases a Pickup", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  const started = await send(p, order.sessionId, await addReader(p));
  const webhook = await tap(p, order.sessionId, "APPROVED");
  await createCardReaderExpirySweep({ now: () => new Date(Date.parse(started.body.expiresAt) + 1) }).runOnce();
  await webhook();
  await assertReleasedOnce(p, order);
});

test("while the reader waits a Pickup can be neither changed nor discarded; after a cancel it can", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, await addReader(p)));
  const oneBeer = [{ productId: String(p.beer._id), quantity: 1 }];
  const edit = (payload) => p.staff.ask("order.update", { orderId: order._id, items: oneBeer, ...payload });
  const discard = () => p.staff.ask("order.cancel", { orderId: order._id });
  for (const refused of [await edit(), await edit({ pickup: { guestName: "Bob" } }), await discard()]) {
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, "BILL_FROZEN");
  }
  await assertStillHeld(p, order);
  const bill = await p.bill(order.sessionId);
  assert.deepEqual([bill.session.status, bill.session.guestName, bill.totalCents], ["paying", "Ada", 1450]);

  ok(await cancel(p, order.sessionId));
  assert.equal((await edit()).ok, true);
  assert.equal((await discard()).ok, true);
  await p.staff.event("session.closed", (data) => data.sessionId === order.sessionId);
  const closed = await send(p, order.sessionId, (await p.api("get", "/restaurant/card-readers")).body.items[0].id, 450);
  assert.deepEqual([closed.status, closed.body.code], [409, "SESSION_CLOSED"]);
});

test("a card that goes through for a Pickup discarded meanwhile is released, never charged", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, await addReader(p)));
  const paymentIntentId = lastPaymentIntentId();
  const { id: stripeReaderId } = stripe.readersOn(p.restaurant.payoutAccount.stripeAccountId)[0];
  // Stripe cannot be reached, so the reader keeps asking for the card.
  stripe.setDown(true);
  ok(await cancel(p, order.sessionId));
  stripe.setDown(false);
  assert.equal((await p.staff.ask("order.cancel", { orderId: order._id })).ok, true);

  await stripe.testHelpers.terminal.readers.presentPaymentMethod(
    stripeReaderId,
    { type: "card_present", card_present: { number: "4242424242424242" } },
    { stripeAccount: p.restaurant.payoutAccount.stripeAccountId }
  );
  const delivered = await deliver(p, "payment_intent.amount_capturable_updated", stripe.paymentIntent(paymentIntentId));
  assert.equal(delivered.status, 200);
  assert.equal(stripe.captures(), 0);
  assert.equal(stripe.paymentIntent(paymentIntentId).status, "canceled");
  assert.equal((await p.bill(order.sessionId)).payment, null);
  await settle();
  assert.equal(events(p, order.sessionId, order._id).includes("order.created"), false);
});

test("a discard racing the start of a Card Reader payment: one of them wins", async () => {
  const p = await place();
  const readerId = await addReader(p);
  for (let round = 0; round < 3; round += 1) {
    const order = await p.order(p.pickup);
    const [started, discarded] = await Promise.all([
      send(p, order.sessionId, readerId),
      p.staff.ask("order.cancel", { orderId: order._id }),
    ]);
    const { session } = await p.bill(order.sessionId);
    if (discarded.ok) {
      assert.deepEqual([started.status, started.body.code], [409, "SESSION_CLOSED"]);
      assert.equal(session.status, "closed");
    } else {
      ok(started);
      assert.equal(discarded.error.code, "BILL_FROZEN");
      assert.equal(session.status, "paying");
      ok(await cancel(p, order.sessionId));
    }
  }
});

test("cash wins over a waiting Card Reader and releases a Pickup once; closing it unpaid discards it", async () => {
  const p = await place();
  const readerId = await addReader(p);
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, readerId));
  const paid = await p.pay(order.sessionId);
  assert.deepEqual([paid.status, paid.body.pickupNumber], [201, 1]);
  assert.equal((await p.staff.event("bill.unfrozen")).reason, "STAFF_PAYMENT");
  assert.equal(stripe.paymentIntent(lastPaymentIntentId()).status, "canceled");
  await settle();
  assert.equal(events(p, order.sessionId, order._id).filter((name) => name === "order.created").length, 1);

  const left = await p.order(p.pickup);
  ok(await send(p, left.sessionId, readerId));
  const closed = await p.api("post", `/sessions/${left.sessionId}/close`, { unpaidReason: "Guest left" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(stripe.paymentIntent(lastPaymentIntentId()).status, "canceled");
  const board = await p.board();
  assert.deepEqual(board.sessions.map(({ _id }) => _id), [order.sessionId]);
  assert.deepEqual(board.recentlyClosed, []);
});

test("closing a Pickup whose card just went through records the payment and keeps the released order", async () => {
  const p = await place();
  const order = await p.order(p.pickup);
  ok(await send(p, order.sessionId, await addReader(p)));
  await tap(p, order.sessionId, "APPROVED"); // its webhook has not arrived
  const closed = await p.api("post", `/sessions/${order.sessionId}/close`, { unpaidReason: "Guest left" });
  assert.deepEqual([closed.status, closed.body.code], [409, "PICKUP_IN_PROGRESS"]);
  await assertReleasedOnce(p, order);
});

test("sales statistics count paid Pickups next to tables, whatever the payment method", async () => {
  const p = await place();
  await p.order(p.pickup); // never paid
  const cash = await p.order(p.pickup);
  assert.equal((await p.pay(cash.sessionId)).status, 201);
  const card = await p.order(p.pickup);
  ok(await send(p, card.sessionId, await addReader(p)));
  await (await tap(p, card.sessionId, "APPROVED"))();
  const seated = await p.order(p.atTable);
  assert.equal((await p.pay(seated.sessionId)).status, 201);

  const stats = async (path) => {
    const res = await p.api("get", `/statistics${path}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  assert.deepEqual(await stats("/summary"), {
    ordersCount: 3,
    totalCents: 4350,
    averageOrderCents: 1450,
    itemsSold: 6,
    topItem: { menu_item: "Pizza", numSold: 3, totalCents: 3000 },
  });
  assert.deepEqual(
    (await stats("/sales/menu-items")).map(({ menu_item, numSold, totalCents }) => [menu_item, numSold, totalCents]),
    [["Pizza", 3, 3000], ["Beer", 3, 1350]]
  );
  assert.deepEqual(
    (await stats("/sales/categories")).map(({ category, numSold }) => [category, numSold]),
    [["drinks", 3], ["food", 3]]
  );
  assert.deepEqual((await stats("/orders/by-date")).map(({ ordersCount, totalCents }) => [ordersCount, totalCents]), [[3, 4350]]);
  assert.deepEqual(
    (await stats("/sales/payment-methods")).map(({ group, count, totalCents }) => [group, count, totalCents]),
    [["CASH", 2, 2900], ["CARD", 1, 1450], ["ONLINE", 0, 0]]
  );
});
