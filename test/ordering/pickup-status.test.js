process.env.JWT_SECRET = "test-secret-pickup-status";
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
import { createGuestNameSweep } from "../../src/jobs/guestNameSweep.js";
import Payment from "../../src/modules/payments/payment.model.js";
import Refund from "../../src/modules/payments/refund.model.js";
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

// The guest of an online Pickup follows it through its private link (#159),
// from paying to handed over, over HTTP and the WebSocket as they see it.

const WEBHOOK_SECRET = "whsec_pickup_status_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_pickup_status",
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

const connect = (token, as = "token") =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${as}=${encodeURIComponent(token)}`);
    const messages = [];
    ws.on("message", (buf) => messages.push(JSON.parse(buf.toString())));
    const closed = new Promise((done) => {
      ws.on("close", (code) => done(code));
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        messages,
        closed,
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
  const as = (bearer) => (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${bearer}`).send(body);
  const api = as(token);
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
    as,
    guest,
    staff: await connect(token),
    // A guest without any token presses "Pay".
    start: (body = {}) =>
      guest("post", "/pickups", { clientOrderId: randomUUID(), guestName: "Ada", items: pizzaAndBeer, ...body }),
    board: async () => (await api("get", "/staff/board")).body,
  };
};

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
  await Promise.all([Payment.init(), Refund.init(), TableSession.init(), Order.init()]);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  sockets = attachWebSocket(server);
}, { timeout: 180000 });

test.beforeEach(async () => {
  // The sweep looks across restaurants: leave it only this test's.
  for (const model of [Order, Payment, Refund]) await model.deleteMany({}).setOptions({ skipTenant: true });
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

const statusOf = (pickupToken) => request(app).get(`/api/v1/pickups/${pickupToken}`);
const read = async (pickupToken) => {
  const res = await statusOf(pickupToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const exchange = (pickupToken) => request(app).post(`/api/v1/pickups/${pickupToken}/guest-token`);

const placed = async (p, body) => {
  const started = await p.start(body);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return started.body;
};

// Staff move a ticket, or without a station the whole order.
const move = async (p, orderId, status, station) => {
  const ack = await p.staff.ask("order.status", { orderId, status, ...(station ? { station } : {}) });
  assert.equal(ack.ok, true, JSON.stringify(ack));
};

const PIZZA = { title: "Pizza", quantity: 1, refundedQuantity: 0, unitPriceCents: 1000, lineTotalCents: 1000, notes: "no basil", station: "kitchen" };
const BEER = { title: "Beer", quantity: 1, refundedQuantity: 0, unitPriceCents: 450, lineTotalCents: 450, notes: "", station: "bar" };

test("the pickup token alone shows the Pickup: waiting for its payment, then paid with its number and receipt", async () => {
  const p = await place();
  const items = [{ productId: String(p.pizza._id), quantity: 1, notes: "no basil" }, { productId: String(p.beer._id), quantity: 1 }];
  const { pickupToken, url } = await placed(p, { items });
  const waiting = await statusOf(pickupToken);
  assert.equal(waiting.headers["cache-control"], "no-store");
  assert.deepEqual(waiting.body, {
    status: "awaiting_payment",
    pickupNumber: null,
    guestName: "Ada",
    items: [PIZZA, BEER],
    tickets: [{ station: "kitchen", status: "pending" }, { station: "bar", status: "pending" }],
    rev: 1,
    totalCents: 1450,
    receiptToken: null,
    refundedCents: 0,
    refunds: [],
    closedAt: null,
    latePaymentRefund: null,
  });

  await pay(p, url);
  const paid = await read(pickupToken);
  assert.deepEqual([paid.status, paid.pickupNumber, paid.guestName, paid.rev, paid.closedAt], ["pending", 1, "Ada", 2, null]);
  const receipt = await request(app).get(`/api/v1/receipts/${paid.receiptToken}`);
  assert.deepEqual([receipt.status, receipt.body.pickupNumber, receipt.body.totalCents], [200, 1, 1450]);
});

test("a wrong pickup token finds nothing, whatever it is", async () => {
  const p = await place();
  const { pickupToken } = await placed(p);
  const { sessionId } = await Order.findOne({ restaurantId: p.restaurantId }).lean();
  for (const wrong of ["0".repeat(32), pickupToken.slice(1), pickupToken.toUpperCase().replace(/^./, "A"), `${pickupToken}0`, String(sessionId), "x"]) {
    for (const res of [await statusOf(wrong), await exchange(wrong)]) {
      assert.deepEqual([res.status, res.body.code], [404, "NOT_FOUND"], wrong);
    }
  }
});

test("a paid Pickup shows as paid while its webhook is late, and is still paid once when the webhook comes", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p);
  const checkout = await payOnStripe(p, url);
  const reads = await Promise.all([read(pickupToken), read(pickupToken)]);
  assert.ok(reads.some(({ pickupNumber }) => pickupNumber === 1), JSON.stringify(reads));
  assert.equal((await deliver(p.stripeAccountId, "checkout.session.completed", checkout)).status, 200);
  const paid = await read(pickupToken);
  assert.deepEqual([paid.status, paid.pickupNumber], ["pending", 1]);
  assert.equal(await Payment.countDocuments({ restaurantId: p.restaurantId }), 1);
});

test("while Stripe cannot be asked the Pickup still waits for its payment", async () => {
  const p = await place();
  const { pickupToken } = await placed(p);
  stripe.checkout.sessions.retrieve = async () => {
    throw new Error("Stripe is down");
  };
  assert.equal((await read(pickupToken)).status, "awaiting_payment");
});

test("a Pickup whose checkout expired is abandoned: no number, no receipt", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p);
  const id = checkoutIdOf(url);
  const expired = await stripe.checkout.sessions.expire(id, {}, { stripeAccount: p.stripeAccountId });
  assert.equal((await deliver(p.stripeAccountId, "checkout.session.expired", expired)).status, 200);
  const over = await read(pickupToken);
  assert.deepEqual([over.status, over.pickupNumber, over.receiptToken], ["abandoned", null, null]);
});

// The status page's own connection: the pickup token for a guest token, that
// for a ticket, and the ticket for a socket.
const follow = async (p, pickupToken) => {
  const exchanged = await exchange(pickupToken);
  assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
  const { token } = exchanged.body;
  const issued = await p.as(token)("post", "/ws-ticket");
  assert.equal(issued.status, 200);
  const page = await connect(issued.body.ticket, "ticket");
  // Events reach it once it is admitted; any answer says that it is.
  assert.equal((await page.ask("order.create", {})).ok, false);
  return { ...page, token, as: p.as(token) };
};

test("a guest who connects before paying sees it paid, prepared, ready and handed over, and the end comes last", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p);
  const page = await follow(p, pickupToken);
  await pay(p, url);
  const { order } = await page.event("order.created");
  await page.event("bill.paid");
  assert.deepEqual(page.events(), ["order.created", "bill.paid"]);

  for (const [station, status] of [["bar", "accepted"], ["bar", "preparing"], ["bar", "ready"], ["bar", "served"]]) {
    await move(p, order._id, status, station);
  }
  const drinks = await page.event("order.statusChanged", ({ tickets }) => tickets[1].status === "served");
  assert.equal(drinks.status, "pending");
  for (const status of ["accepted", "preparing", "ready"]) {
    await move(p, order._id, status, "kitchen");
    const event = await page.event("order.statusChanged", (data) => data.status === status);
    const shown = await read(pickupToken);
    assert.deepEqual([shown.status, shown.rev, shown.closedAt], [event.status, event.rev, null]);
    assert.deepEqual(shown.tickets, [{ station: "kitchen", status }, { station: "bar", status: "served" }]);
  }
  await move(p, order._id, "served", "kitchen");
  assert.equal(await page.closed, 4004);
  const [last, end] = page.messages.slice(-2);
  assert.deepEqual([last.event, last.data.status, end.event], ["order.statusChanged", "served", "session.closed"]);

  // Afterwards: the page still opens, there is just nothing left to follow.
  const over = await read(pickupToken);
  assert.deepEqual([over.status, over.pickupNumber, over.guestName, over.items.length], ["served", 1, "Ada", 2]);
  assert.ok(over.closedAt);
  assert.equal((await request(app).get(`/api/v1/receipts/${over.receiptToken}`)).status, 200);
  const late = await exchange(pickupToken);
  assert.deepEqual([late.status, late.body.code], [409, "SESSION_CLOSED"]);
  assert.equal(await (await connect(page.token)).closed, 4004);
});

test("the guest sees a refund only once it is done: what, how much and its receipt, never why or by whom", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p);
  await pay(p, url);
  const paid = await read(pickupToken);
  const guest = await follow(p, pickupToken);
  const { sessionId } = await Order.findOne({ restaurantId: p.restaurantId }).lean();
  stripe.nextRefund({ status: "pending", pending_reason: "processing" });
  const asked = await p.api("post", `/sessions/${sessionId}/refunds`, { reason: "Guest was rude", clientRefundId: randomUUID() });
  assert.deepEqual([asked.status, asked.body.status], [201, "pending"]);
  await settle();
  assert.deepEqual(await read(pickupToken), paid);
  assert.equal(guest.events().includes("bill.refunded"), false);

  const [made] = stripe.refundsOn(p.stripeAccountId);
  assert.equal((await deliver(p.stripeAccountId, "refund.updated", stripe.changeRefund(made.id, { status: "succeeded" }))).status, 200);
  assert.equal(await guest.closed, 4004);
  assert.deepEqual(guest.events().slice(-3), ["order.updated", "bill.refunded", "session.closed"]);
  const refunded = await read(pickupToken);
  const [{ refundedAt, receiptToken }] = refunded.refunds;
  assert.deepEqual(refunded.refunds, [{ amountCents: 1450, refundedAt, receiptToken }]);
  assert.ok(refundedAt && refunded.closedAt);
  assert.deepEqual([refunded.status, refunded.refundedCents, refunded.receiptToken], ["cancelled", 1450, paid.receiptToken]);
  assert.deepEqual(
    refunded.items.map(({ quantity, refundedQuantity, lineTotalCents }) => [quantity, refundedQuantity, lineTotalCents]),
    [[1, 1, 1000], [1, 1, 450]]
  );
  const receipt = await request(app).get(`/api/v1/refund-receipts/${receiptToken}`);
  assert.deepEqual([receipt.status, receipt.body.totalCents], [200, 1450]);
  for (const seen of [refunded, receipt.body, guest.messages]) assert.equal(/rude|refundedBy/.test(JSON.stringify(seen)), false);

  // The guest's bank sent the money back: it is not shown as refunded any more.
  const bounced = stripe.changeRefund(made.id, { status: "failed", failure_reason: "declined" });
  assert.equal((await deliver(p.stripeAccountId, "refund.failed", bounced)).status, 200);
  assert.deepEqual(await read(pickupToken), { ...refunded, refundedCents: 0, refunds: [] });
});

test("the guest sees which items were refunded and which they still get, until the rest is handed over", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p, {
    items: [{ productId: String(p.pizza._id), quantity: 2 }, { productId: String(p.beer._id), quantity: 1 }],
  });
  await pay(p, url);
  const guest = await follow(p, pickupToken);
  const order = await Order.findOne({ restaurantId: p.restaurantId }).lean();
  const refund = async (product) => {
    const lines = [{ productId: String(product._id), quantity: 1 }];
    const res = await p.api("post", `/sessions/${order.sessionId}/refunds`, { reason: "Sold out", clientRefundId: randomUUID(), lines });
    assert.deepEqual([res.status, res.body.status], [201, "done"]);
    await settle();
    return res.body;
  };
  const shown = ({ status, items, tickets, totalCents, refundedCents, refunds, closedAt }) => ({
    status,
    items: items.map(({ title, quantity, refundedQuantity }) => [title, quantity, refundedQuantity]),
    tickets: tickets.map((ticket) => ticket.status),
    totalCents,
    refundedCents,
    refunds: refunds.map(({ amountCents, receiptToken }) => [amountCents, receiptToken]),
    isOver: closedAt !== null,
  });

  const pizza = await refund(p.pizza);
  assert.deepEqual(guest.events().slice(-2), ["order.updated", "bill.refunded"]);
  const afterPizza = {
    status: "pending",
    items: [["Pizza", 2, 1], ["Beer", 1, 0]],
    tickets: ["pending", "pending"],
    totalCents: 1450,
    refundedCents: 1000,
    refunds: [[1000, pizza.receiptToken]],
    isOver: false,
  };
  assert.deepEqual(shown(await read(pickupToken)), afterPizza);

  await move(p, String(order._id), "accepted", "kitchen");
  const beer = await refund(p.beer);
  const afterBeer = {
    ...afterPizza,
    // The kitchen's: nothing else is left.
    status: "accepted",
    items: [["Pizza", 2, 1], ["Beer", 1, 1]],
    tickets: ["accepted", "cancelled"],
    totalCents: 1000,
    refundedCents: 1450,
    refunds: [[1000, pizza.receiptToken], [450, beer.receiptToken]],
  };
  assert.deepEqual(shown(await read(pickupToken)), afterBeer);

  for (const status of ["preparing", "ready", "served"]) await move(p, String(order._id), status, "kitchen");
  assert.equal(await guest.closed, 4004);
  assert.deepEqual(shown(await read(pickupToken)), { ...afterBeer, status: "served", tickets: ["served", "cancelled"], isOver: true });
});

test("a Pickup's guest cannot send anything, before or after paying", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p);
  const { _id, sessionId } = await Order.findOne({ restaurantId: p.restaurantId }).lean();
  const orderId = String(_id);
  const messages = [
    ["order.create", { clientOrderId: randomUUID(), items: p.pizzaAndBeer }],
    ["order.create", { clientOrderId: randomUUID(), items: p.pizzaAndBeer, pickup: {} }],
    ["order.update", { orderId, items: p.pizzaAndBeer }],
    ["order.cancel", { orderId, reason: "changed my mind" }],
    ["order.status", { orderId, status: "served" }],
    ["waiter.call", {}],
    ["waiter.dismiss", { sessionId: String(sessionId) }],
  ];
  const refuseAll = async () => {
    const { ask } = await follow(p, pickupToken);
    for (const [type, payload] of messages) {
      const ack = await ask(type, payload);
      assert.deepEqual([ack.ok, ack.error?.code], [false, "FORBIDDEN"], type);
    }
  };
  await refuseAll();
  await pay(p, url);
  await refuseAll();
  await settle();
  assert.deepEqual(p.staff.events(), ["pickup.updated", "order.created", "bill.paid"]);
  assert.equal(await Order.countDocuments({ restaurantId: p.restaurantId }), 1);
  assert.equal((await read(pickupToken)).status, "pending");
});

test("a Pickup's guest token opens no HTTP route, also not those of a guest at a table", async () => {
  const p = await place();
  const { pickupToken } = await placed(p);
  const { sessionId } = await Order.findOne({ restaurantId: p.restaurantId }).lean();
  const { as } = await follow(p, pickupToken);
  for (const [method, path] of [
    ["get", `/sessions/${sessionId}/bill`],
    ["get", `/sessions/${sessionId}/receipt-token`],
    ["post", `/sessions/${sessionId}/online-payment`],
    ["post", `/sessions/${sessionId}/online-payment/cancel`],
    ["post", `/sessions/${sessionId}/payments`],
    ["post", `/sessions/${sessionId}/close`],
    ["get", "/menu-items"],
    ["get", "/orders"],
    ["get", "/staff/board"],
  ]) {
    const res = await as(method, path);
    assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
  }
  assert.equal((await read(pickupToken)).status, "awaiting_payment");
});

test("a Pickup's guest hears nothing about another guest's Pickup, a table, or another restaurant", async () => {
  const [p, elsewhere] = [await place(), await place()];
  const ada = await placed(p);
  const grace = await placed(p, { guestName: "Grace" });
  const other = await placed(elsewhere, { guestName: "Linus" });

  const table = await p.api("post", "/table", { tableNumber: 7, capacity: 2 });
  assert.equal(table.status, 201, JSON.stringify(table.body));
  const seated = await request(app).post(`/api/v1/auth/table/${table.body.qrCode}`).send({});
  assert.equal(seated.status, 200, JSON.stringify(seated.body));
  const atTable = await connect(seated.body.token);
  assert.equal((await atTable.ask("waiter.call", {})).ok, true);

  const page = await follow(p, ada.pickupToken);
  assert.equal((await atTable.ask("order.create", { clientOrderId: randomUUID(), items: p.pizzaAndBeer })).ok, true);
  await pay(p, grace.url);
  await pay(elsewhere, other.url);
  const { order } = await p.staff.event("order.created", (data) => data.order.tableId === null);
  await move(p, order._id, "accepted");
  await settle();
  assert.deepEqual(page.events(), []);

  for (const [{ pickupToken }, name] of [[ada, "Ada"], [grace, "Grace"], [other, "Linus"]]) {
    assert.equal((await read(pickupToken)).guestName, name);
  }
});

const DAY_MS = 24 * 60 * 60 * 1000;
const sweepNamesIn = (days) =>
  createGuestNameSweep({ now: () => new Date(Date.now() + days * DAY_MS) }).runOnce();

test("a guest's name is deleted 30 days after the Pickup closed, everywhere; nothing else about it changes", async () => {
  const p = await place();
  const { pickupToken, url } = await placed(p);
  await pay(p, url);
  const { order } = await p.staff.event("order.created");
  for (const status of ["accepted", "preparing", "ready", "served"]) await move(p, order._id, status);
  await createTseSweep().runOnce();
  const before = await read(pickupToken);
  assert.equal(before.status, "served");
  // Opened long before it closed: only the closing counts.
  await TableSession.updateOne({ _id: order.sessionId, restaurantId: p.restaurantId }, { $set: { openedAt: new Date(Date.now() - 20 * DAY_MS) } });

  const records = async () => [
    await Order.find({ restaurantId: p.restaurantId }).lean(),
    await Payment.find({ restaurantId: p.restaurantId }).lean(),
    (await request(app).get(`/api/v1/receipts/${before.receiptToken}`)).body,
    (await p.api("get", "/orders")).body,
  ];
  const kept = await records();
  assert.equal(kept[2].signature.status, "SIGNED");
  const nameForStaff = async () => (await p.api("get", `/sessions/${order.sessionId}/bill`)).body.session.guestName;

  await sweepNamesIn(29);
  assert.equal((await read(pickupToken)).guestName, "Ada");
  assert.equal(await nameForStaff(), "Ada");

  await sweepNamesIn(31);
  assert.deepEqual(await read(pickupToken), { ...before, guestName: null });
  assert.equal(await nameForStaff(), null);
  assert.deepEqual(await records(), kept);
  assert.equal(JSON.stringify(kept).includes("Ada"), false);
});

test("names of Pickups nobody paid are deleted too: discarded, abandoned, and left open", async () => {
  const p = await place();
  const counter = async (guestName) => {
    const ack = await p.staff.ask("order.create", { clientOrderId: randomUUID(), items: p.pizzaAndBeer, pickup: { guestName } });
    assert.equal(ack.ok, true, JSON.stringify(ack));
    return ack.data.order;
  };
  const discarded = await counter("Grace");
  assert.equal((await p.staff.ask("order.cancel", { orderId: discarded._id })).ok, true);
  await counter("Linus");
  const neverPaid = await placed(p);
  const abandoned = await placed(p, { guestName: "Alan" });
  const expired = await stripe.checkout.sessions.expire(checkoutIdOf(abandoned.url), {}, { stripeAccount: p.stripeAccountId });
  await deliver(p.stripeAccountId, "checkout.session.expired", expired);
  // Read where they are kept: staff cannot see most of these.
  const names = async () =>
    (await TableSession.find({ restaurantId: p.restaurantId }).lean()).flatMap(({ pickup }) => pickup.guestName ?? []).sort();

  await sweepNamesIn(29);
  assert.deepEqual(await names(), ["Ada", "Alan", "Grace", "Linus"]);
  await sweepNamesIn(31);
  assert.deepEqual(await names(), []);
  assert.equal((await read(neverPaid.pickupToken)).guestName, null);
});
