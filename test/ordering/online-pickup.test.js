process.env.JWT_SECRET = "test-secret-online-pickup";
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
import { createTseSweep } from "../../src/jobs/tseSweep.js";
import Payment from "../../src/modules/payments/payment.model.js";
import { signing } from "../../src/modules/payments/signing.js";
import Order from "../../src/modules/ordering/order.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { setFiskalyClient, setupTse } from "../../src/modules/tse/tse.service.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";
import { createFakeStripe } from "../support/fakeStripe.js";

// A guest orders a Pickup from the restaurant's public address (#157): the
// order is held and hidden until Stripe confirms the payment. Everything goes
// over HTTP and the WebSocket, as guests, staff and Stripe see it.

const WEBHOOK_SECRET = "whsec_online_pickup_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_online_pickup",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: "https://guest.example.com",
  STRIPE_APPLICATION_FEE_BPS: "100",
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
        events: () => messages.filter((message) => message.type === "event").map((message) => message.event),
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

// A restaurant that takes online Pickups, with a pizza (10.00 €, kitchen), a
// beer (4.50 €, bar), and a staff screen connected.
const place = async (settings = {}) => {
  const suffix = randomUUID().slice(0, 8);
  const slug = `r-${suffix}`;
  const stripeAccountId = `acct_${suffix}`;
  const restaurant = await Restaurant.create({
    name: `R${suffix}`,
    slug,
    legal: LEGAL,
    pickupEnabled: true,
    payoutAccount: { stripeAccountId, chargesEnabled: true, detailsSubmitted: true },
    ...settings,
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
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", position: 1 });
  const drinks = await Category.create({ restaurantId, name: "drinks", station: "bar", position: 2 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: drinks._id, inStock: true });
  const token = generateToken(owner);
  const api = (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
  const pizzaAndBeer = [{ productId: String(pizza._id), quantity: 1 }, { productId: String(beer._id), quantity: 1 }];
  const guest = (method, path, body) => request(app)[method](`/api/v1/r/${slug}${path}`).send(body);
  return {
    restaurantId,
    slug,
    stripeAccountId,
    pizza,
    beer,
    pizzaAndBeer,
    api,
    guest,
    staff: await connect(token),
    // A guest without any token presses "Pay".
    start: (body = {}) =>
      guest("post", "/pickups", { clientOrderId: randomUUID(), guestName: "Ada", items: pizzaAndBeer, ...body }),
    board: async () => (await api("get", "/staff/board")).body,
    // What this restaurant sold, wherever staff and owners can see it.
    sales: async () => {
      const [history, summary, total, byItem, byDate, byCategory, byMethod] = await Promise.all([
        api("get", "/orders"),
        api("get", "/statistics/summary"),
        api("get", "/statistics/sales"),
        api("get", "/statistics/sales/menu-items"),
        api("get", "/statistics/orders/by-date"),
        api("get", "/statistics/sales/categories"),
        api("get", "/statistics/sales/payment-methods"),
      ]);
      const items = await MenuItem.find({ restaurantId }).lean();
      return {
        history: history.body.total,
        summary: summary.body.totalCents,
        total: total.body.totalCents,
        byItem: byItem.body.length,
        byDate: byDate.body.length,
        byCategory: byCategory.body.length,
        online: byMethod.body.find(({ group }) => group === "ONLINE").totalCents,
        itemsSold: items.reduce((sum, item) => sum + item.numSold, 0),
      };
    },
  };
};

const NO_SALES = { history: 0, summary: 0, total: 0, byItem: 0, byDate: 0, byCategory: 0, online: 0, itemsSold: 0 };

const deliver = (account, type, object) => {
  const { body, signature } = stripe.signedEvent(
    {
      id: `evt_${randomUUID()}`,
      object: "event",
      type,
      account,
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

// The Checkout Session behind the address the guest was sent to.
const checkoutIdOf = (url) => url.split("/").at(-1);

// The guest pays on Stripe. Returns what Stripe then says in its webhook.
const payOnStripe = async (p, url) => {
  const id = checkoutIdOf(url);
  stripe.completeCheckoutSession(id);
  return stripe.checkout.sessions.retrieve(id, {}, { stripeAccount: p.stripeAccountId });
};

// The guest pays on Stripe, and Stripe tells us.
const pay = async (p, url) => {
  const delivered = await deliver(p.stripeAccountId, "checkout.session.completed", await payOnStripe(p, url));
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
};

// Longer than any event takes to arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  await Promise.all([Payment.init(), TableSession.init(), Order.init()]);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  sockets = attachWebSocket(server);
}, { timeout: 180000 });

test.beforeEach(async () => {
  // The sweep looks across restaurants: leave it only this test's.
  for (const model of [Order, Payment]) await model.deleteMany({}).setOptions({ skipTenant: true });
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  fiskaly = createFakeFiskaly();
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));
  // The tests sign with the sweep.
  signing.requestSigning = async () => {};
});

test.afterEach(() => {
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

test("a guest without a token pays on Stripe, and the order reaches the board with its number and tickets", async () => {
  const p = await place();
  const started = await p.start();
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.match(started.body.pickupToken, /^[0-9a-f]{32}$/);
  assert.equal(started.body.totalCents, 1450);
  assert.equal(started.body.paid, false);
  assert.match(started.body.url, /^https:\/\/checkout\.stripe\.test\//);
  const minutes = (new Date(started.body.expiresAt) - Date.now()) / 60_000;
  assert.ok(minutes > 29 && minutes < 32, `expires in ${minutes} minutes`);

  await pay(p, started.body.url);
  const { session } = await p.staff.event("pickup.updated");
  assert.deepEqual(
    [session.kind, session.pickupNumber, session.guestName, session.tableId, session.heldOrder],
    ["pickup", 1, "Ada", null, null]
  );
  const { order } = await p.staff.event("order.created");
  assert.equal(order.held, false);
  assert.deepEqual(order.tickets.map(({ station, status }) => [station, status]), [["kitchen", "pending"], ["bar", "pending"]]);
  const paid = await p.staff.event("bill.paid");
  assert.deepEqual([paid.method, paid.totalCents, paid.sessionId], ["ONLINE", 1450, session._id]);

  const board = await p.board();
  assert.deepEqual(board.sessions.map(({ _id, status, pickupNumber, payment }) => [_id, status, pickupNumber, payment.method]), [
    [session._id, "open", 1, "ONLINE"],
  ]);
  assert.deepEqual(board.orders.map(({ _id }) => _id), [order._id]);
  assert.equal(JSON.stringify([board, p.staff.messages]).includes(started.body.pickupToken), false);

  // Worked and handed over like any Pickup.
  for (const status of ["accepted", "preparing", "ready", "served"]) {
    const moved = await p.staff.ask("order.status", { orderId: order._id, status });
    assert.equal(moved.ok, true, JSON.stringify(moved));
  }
  await p.staff.event("session.closed");
});

test("before payment nothing about it reaches staff, history, statistics or the TSE; after payment all of it does", async () => {
  const p = await place();
  const started = await p.start();
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const recorded = fiskaly.calls.length;
  await createTseSweep().runOnce();
  await settle();

  assert.deepEqual(p.staff.events(), []);
  const board = await p.board();
  assert.deepEqual([board.sessions, board.orders, board.recentlyClosed], [[], [], []]);
  assert.deepEqual(await p.sales(), NO_SALES);
  assert.equal(fiskaly.calls.length, recorded);

  await pay(p, started.body.url);
  assert.deepEqual(await p.sales(), {
    history: 1, summary: 1450, total: 1450, byItem: 2, byDate: 1, byCategory: 2, online: 1450, itemsSold: 2,
  });
  await createTseSweep().runOnce();
  await p.staff.event("payment.signed");
});

test("staff who know the ids of an unpaid online Pickup still find nothing", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  await p.start({ clientOrderId });
  // Staff can't learn these ids; read them where they are kept.
  const { _id, sessionId } = await Order.findOne({ restaurantId: p.restaurantId, clientOrderId }).lean();

  for (const [method, path, body] of [
    ["get", `/orders/${_id}`],
    ["get", `/sessions/${sessionId}/bill`],
    ["get", `/sessions/${sessionId}/receipt-token`],
    ["post", `/sessions/${sessionId}/close`, { unpaidReason: "gone" }],
    ["post", `/sessions/${sessionId}/payments`, { method: "CASH", clientPaymentId: randomUUID(), expectedTotalCents: 1450 }],
    ["post", `/sessions/${sessionId}/refunds`, { reason: "gone", clientRefundId: randomUUID() }],
    ["post", `/sessions/${sessionId}/online-payment`],
    ["post", `/sessions/${sessionId}/online-payment/cancel`],
    ["post", `/sessions/${sessionId}/card-reader-payment`, { readerId: String(_id), expectedTotalCents: 1450 }],
    ["post", `/sessions/${sessionId}/card-reader-payment/retry`, { expectedTotalCents: 1450 }],
    ["post", `/sessions/${sessionId}/card-reader-payment/cancel`],
    ["post", `/sessions/${sessionId}/card-reader-payment/test-card`, { card: "APPROVED" }],
  ]) {
    const res = await p.api(method, path, body);
    assert.equal(res.status, 404, `${method} ${path}: ${JSON.stringify(res.body)}`);
  }
  const orderId = String(_id);
  for (const [type, payload] of [
    ["order.update", { orderId, items: p.pizzaAndBeer }],
    ["order.status", { orderId, status: "accepted" }],
    ["order.status", { orderId, status: "cancelled" }],
    ["order.cancel", { orderId }],
    ["order.create", { clientOrderId: randomUUID(), sessionId: String(sessionId), items: p.pizzaAndBeer }],
  ]) {
    const ack = await p.staff.ask(type, payload);
    assert.equal(ack.error?.code, "NOT_FOUND", `${type}: ${JSON.stringify(ack)}`);
  }
  const reused = await p.staff.ask("order.create", { clientOrderId, items: p.pizzaAndBeer, pickup: {} });
  assert.equal(reused.error?.code, "VALIDATION", JSON.stringify(reused));
  await settle();
  assert.deepEqual(p.staff.events(), []);
});

test("a checkout that expires unpaid stays invisible to staff", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const started = await p.start({ clientOrderId });
  const id = checkoutIdOf(started.body.url);
  await stripe.checkout.sessions.expire(id, {}, { stripeAccount: p.stripeAccountId });
  const expired = await stripe.checkout.sessions.retrieve(id, {}, { stripeAccount: p.stripeAccountId });
  assert.equal((await deliver(p.stripeAccountId, "checkout.session.expired", expired)).status, 200);
  await settle();

  assert.deepEqual(p.staff.events(), []);
  const board = await p.board();
  assert.deepEqual([board.sessions, board.orders, board.recentlyClosed], [[], [], []]);
  assert.deepEqual(await p.sales(), NO_SALES);
  const again = await p.start({ clientOrderId });
  assert.deepEqual([again.status, again.body.code], [409, "SESSION_CLOSED"]);
});

test("prices come from the menu, never from the request", async () => {
  const p = await place();
  const started = await p.start({
    totalCents: 1,
    items: [{ productId: String(p.pizza._id), quantity: 2, priceCents: 1, unitPriceCents: 1, lineTotalCents: 1, notes: "no basil" }],
  });
  assert.deepEqual([started.status, started.body.totalCents], [201, 2000]);
  const [, params] = stripe.calls.find(([op]) => op === "checkout.sessions.create");
  assert.deepEqual(params.line_items.map((line) => [line.quantity, line.price_data.unit_amount]), [[2, 1000]]);

  await pay(p, started.body.url);
  const { order } = await p.staff.event("order.created");
  assert.deepEqual([order.totalCents, order.items[0].unitPriceCents, order.items[0].notes], [2000, 1000, "no basil"]);
});

test("a guest already paying gets their order though pickup is switched off and an item sells out", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const started = await p.start({ clientOrderId });
  await Restaurant.updateOne({ _id: p.restaurantId }, { $set: { pickupEnabled: false } });
  await MenuItem.updateOne({ _id: p.pizza._id, restaurantId: p.restaurantId }, { $set: { inStock: false, priceCents: 9900 } });

  const again = await p.start({ clientOrderId });
  assert.deepEqual([again.status, again.body], [200, started.body]);
  await pay(p, started.body.url);
  assert.equal((await p.staff.event("bill.paid")).totalCents, 1450);
});

test("the money goes to the restaurant's own Stripe account, the guest comes back to their Pickup, and there is a Receipt", async () => {
  const p = await place();
  const { body } = await p.start();
  const [, params, options] = stripe.calls.find(([op]) => op === "checkout.sessions.create");
  assert.equal(options.stripeAccount, p.stripeAccountId);
  assert.equal(params.payment_intent_data.application_fee_amount, 15);
  const page = `https://guest.example.com/r/${p.slug}/pickup/${body.pickupToken}`;
  assert.deepEqual([params.success_url, params.cancel_url], [`${page}?payment=return`, `${page}?payment=cancelled`]);

  await pay(p, body.url);
  const { receiptToken } = await p.staff.event("bill.paid");
  await createTseSweep().runOnce();
  const receipt = await request(app).get(`/api/v1/receipts/${receiptToken}`);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.deepEqual(
    [receipt.body.method, receipt.body.totalCents, receipt.body.signature.status, receipt.body.paymentDetails.last4],
    ["ONLINE", 1450, "SIGNED", "4242"]
  );
});

test("a payment reported by another restaurant's Stripe account releases nothing", async () => {
  const p = await place();
  const other = await place();
  const { body } = await p.start();
  const checkout = await payOnStripe(p, body.url);
  assert.equal((await deliver(other.stripeAccountId, "checkout.session.completed", checkout)).status, 200);
  await settle();
  assert.deepEqual(p.staff.events(), []);
  assert.deepEqual((await p.board()).sessions, []);
});

test("repeated and racing webhooks release the order once", async () => {
  const p = await place();
  const { body } = await p.start();
  const checkout = await payOnStripe(p, body.url);
  const tell = () => deliver(p.stripeAccountId, "checkout.session.completed", checkout);
  const racing = await Promise.all([tell(), tell(), tell(), tell()]);
  assert.deepEqual(racing.map(({ status }) => status), [200, 200, 200, 200]);
  assert.equal((await tell()).status, 200);
  await settle();

  assert.deepEqual(p.staff.events().sort(), ["bill.paid", "order.created", "pickup.updated"]);
  const sales = await p.sales();
  assert.deepEqual([sales.history, sales.itemsSold, sales.online], [1, 2, 1450]);
  assert.equal((await p.board()).sessions[0].pickupNumber, 1);
  assert.equal(stripe.refundsCreated(), 0);
});

test("the same order id again, also at the same moment, is the same checkout and is charged once", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const taps = await Promise.all([1, 2, 3, 4].map(() => p.start({ clientOrderId })));
  const [first] = taps;
  for (const tap of taps) assert.deepEqual(tap.body, first.body);
  assert.equal(taps.filter(({ status }) => status === 201).length, 1);
  assert.equal(taps.filter(({ status }) => status === 200).length, 3);

  await pay(p, first.body.url);
  const paid = await p.start({ clientOrderId });
  assert.deepEqual([paid.status, paid.body], [
    200,
    { pickupToken: first.body.pickupToken, paid: true, url: null, expiresAt: null, totalCents: 1450 },
  ]);
  const board = await p.board();
  assert.equal(board.sessions.length, 1);
  assert.equal((await p.sales()).online, 1450);
});

test("when Stripe fails, the same order id starts the checkout again, also much later", async () => {
  const p = await place();
  for (const minutesLater of [0, 5, 45]) {
    const clientOrderId = randomUUID();
    stripe.failNext("checkout.sessions.create");
    const failed = await p.start({ clientOrderId });
    assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
    // What a crash before Stripe answered leaves behind is the same.
    await TableSession.updateOne(
      { restaurantId: p.restaurantId, status: "paying", "paymentInProgress.url": { $exists: false } },
      [{ $set: { "paymentInProgress.expiresAt": { $subtract: ["$paymentInProgress.expiresAt", minutesLater * 60_000] } } }],
      { updatePipeline: true }
    );

    const taps = await Promise.all([p.start({ clientOrderId }), p.start({ clientOrderId })]);
    assert.deepEqual(taps.map(({ status }) => status), [200, 200], JSON.stringify(taps.map(({ body }) => body)));
    assert.deepEqual(taps[0].body, taps[1].body);
    assert.ok(new Date(taps[0].body.expiresAt) - Date.now() > 25 * 60_000);
    await pay(p, taps[0].body.url);
    assert.equal((await p.start({ clientOrderId })).body.paid, true);
  }
  assert.deepEqual((await p.board()).sessions.map(({ pickupNumber }) => pickupNumber).sort(), [1, 2, 3]);
  assert.equal(stripe.refundsCreated(), 0);
});

test("a crash after Stripe made the checkout, before it was kept, comes back to that same checkout", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const { body } = await p.start({ clientOrderId });
  await TableSession.updateOne(
    { restaurantId: p.restaurantId, status: "paying" },
    { $unset: { "paymentInProgress.url": 1, "paymentInProgress.checkoutSessionId": 1 } }
  );
  const again = await p.start({ clientOrderId });
  assert.deepEqual([again.status, again.body], [200, body]);
  await pay(p, again.body.url);
  assert.equal((await p.start({ clientOrderId })).body.paid, true);
});

test("a payment whose webhook never came is found when the guest repeats an expired checkout", async () => {
  const p = await place();
  const expire = () =>
    TableSession.updateMany(
      { restaurantId: p.restaurantId, status: "paying" },
      { $set: { "paymentInProgress.expiresAt": new Date(Date.now() - 1000) } }
    );
  const unpaid = randomUUID();
  await p.start({ clientOrderId: unpaid });
  await expire();
  const over = await p.start({ clientOrderId: unpaid });
  assert.deepEqual([over.status, over.body.code], [409, "SESSION_CLOSED"]);

  const clientOrderId = randomUUID();
  const { body } = await p.start({ clientOrderId });
  await payOnStripe(p, body.url);
  await expire();
  const again = await p.start({ clientOrderId });
  assert.deepEqual([again.status, again.body.paid, again.body.pickupToken], [200, true, body.pickupToken]);
  await p.staff.event("order.created");
});

test("an order id of another kind of order is refused and tells nothing about it", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const ack = await p.staff.ask("order.create", { clientOrderId, items: p.pizzaAndBeer, pickup: { guestName: "Grace" } });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const refused = await p.start({ clientOrderId });
  assert.deepEqual([refused.status, refused.body.code], [400, "VALIDATION"]);
  assert.deepEqual(Object.keys(refused.body.details), ["fields"]);
  assert.equal(JSON.stringify(refused.body).includes("Grace"), false);
  // At another restaurant the id is free.
  assert.equal((await (await place()).start({ clientOrderId })).status, 201);
});

test("each refusal has its own reason, starts nothing, and shows before a cart is filled", async () => {
  const p = await place();
  const settings = (change) => Restaurant.updateOne({ _id: p.restaurantId }, change);
  const available = async () => (await p.guest("get", "/pickup")).body;
  assert.deepEqual(await available(), { available: true, reason: null, nextOpensAt: null });

  const refusals = [
    ["PICKUP_DISABLED", { pickupEnabled: false }, { pickupEnabled: true }],
    ["ONLINE_PAYMENT_UNAVAILABLE", { "payoutAccount.chargesEnabled": false }, { "payoutAccount.chargesEnabled": true }],
    ["ONLINE_PAYMENT_UNAVAILABLE", { "payoutAccount.onlinePaymentsEnabled": false }, { "payoutAccount.onlinePaymentsEnabled": true }],
    ["ONLINE_PAYMENT_UNAVAILABLE", { "tse.setupStep": "INITIALIZED" }, { "tse.setupStep": "DONE" }],
  ];
  for (const [code, off, on] of refusals) {
    await settings({ $set: off });
    assert.deepEqual(await available(), { available: false, reason: code, nextOpensAt: null });
    const res = await p.start();
    assert.deepEqual([res.status, res.body.code], [409, code], JSON.stringify(off));
    await settings({ $set: on });
  }
  for (const name of ["STRIPE_SECRET_KEY", "GUEST_APP_URL"]) {
    delete process.env[name];
    assert.deepEqual(await available(), { available: false, reason: "ONLINE_PAYMENT_UNAVAILABLE", nextOpensAt: null });
    assert.equal((await p.start()).body.code, "ONLINE_PAYMENT_UNAVAILABLE");
    process.env[name] = STRIPE_ENV[name];
  }

  await settings({ $set: { status: "inactive" } });
  for (const res of [await p.start(), await p.guest("get", "/pickup"), await request(app).get("/api/v1/r/nobody/pickup")]) {
    assert.deepEqual([res.status, res.body.code], [404, "NOT_FOUND"]);
  }
  await settings({ $set: { status: "active" } });

  assert.equal(stripe.checkoutSessionsCreated(), 0);
  assert.equal((await p.start()).status, 201);
});

test("every item that cannot be ordered is named: sold out, taken off the menu, or another restaurant's", async () => {
  const p = await place();
  const other = await place();
  const water = await MenuItem.create({ restaurantId: p.restaurantId, title: "Water", priceCents: 0, categoryId: p.beer.categoryId, inStock: true });
  await MenuItem.updateOne({ _id: p.pizza._id, restaurantId: p.restaurantId }, { $set: { inStock: false } });
  await MenuItem.updateOne({ _id: p.beer._id, restaurantId: p.restaurantId }, { $set: { archived: true } });
  const unavailable = [p.pizza, p.beer, other.pizza].map(({ _id }) => String(_id));
  const res = await p.start({ items: [...unavailable, String(water._id)].map((productId) => ({ productId, quantity: 1 })) });
  assert.deepEqual([res.status, res.body.code], [409, "OUT_OF_STOCK"]);
  assert.deepEqual(res.body.details.productIds.sort(), unavailable.sort());

  const free = await p.start({ items: [{ productId: String(water._id), quantity: 1 }] });
  assert.deepEqual([free.status, free.body.code], [422, "BILL_EMPTY"]);
});

test("a request that is not an order is refused by field", async () => {
  const p = await place();
  const cases = [
    [{ guestName: "   " }, "guestName"],
    [{ guestName: undefined }, "guestName"],
    [{ guestName: "x".repeat(61) }, "guestName"],
    [{ guestName: { $gt: "" } }, "guestName"],
    [{ clientOrderId: "1" }, "clientOrderId"],
    [{ clientOrderId: { $ne: null } }, "clientOrderId"],
    [{ items: [] }, "items"],
    [{ items: [{ productId: String(p.pizza._id), quantity: 0 }] }, "items.0.quantity"],
    [{ items: [{ productId: "pizza", quantity: 1 }] }, "items.0.productId"],
  ];
  for (const [body, field] of cases) {
    const res = await p.start(body);
    assert.deepEqual([res.status, res.body.code], [400, "VALIDATION"], JSON.stringify(res.body));
    assert.ok(res.body.details.fields[field], JSON.stringify(res.body));
  }
  assert.equal((await p.guest("post", "/pickups")).status, 400);
});

test("two online Pickups and a counter Pickup are open at once, each with its own number and token", async () => {
  const p = await place();
  const [ada, grace] = await Promise.all([p.start(), p.start({ guestName: "Grace" })]);
  assert.notEqual(ada.body.pickupToken, grace.body.pickupToken);
  const counter = await p.staff.ask("order.create", { clientOrderId: randomUUID(), items: p.pizzaAndBeer, pickup: {} });
  assert.deepEqual((await p.board()).sessions.map(({ _id }) => _id), [counter.data.order.sessionId]);

  await Promise.all([pay(p, ada.body.url), pay(p, grace.body.url)]);
  const numbers = (await p.board()).sessions.map(({ guestName, pickupNumber }) => [guestName, pickupNumber]);
  assert.equal(numbers.length, 3);
  assert.deepEqual(numbers.map(([, number]) => number).sort(), [1, 2, null]);
});
