process.env.JWT_SECRET = "test-secret-abandoned-pickup";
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
import { createOnlinePickupExpirySweep } from "../../src/jobs/onlinePickupExpirySweep.js";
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

// An online Pickup that is not paid (#158): the guest cancels it, its checkout
// expires, or a delayed payment fails. Whatever happens in whatever order, a
// guest who paid ends with either the order released or the money back.
// Everything goes over HTTP and the WebSocket, as guests, staff and Stripe see
// it, except the sweep, which has nobody to ask for it.

const WEBHOOK_SECRET = "whsec_abandoned_pickup_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_abandoned_pickup",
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
    cancel: (pickupToken) => request(app).post(`/api/v1/pickups/${pickupToken}/cancel`),
    status: async (pickupToken) => (await request(app).get(`/api/v1/pickups/${pickupToken}`)).body,
    refunds: async () => (await api("get", "/restaurant/online-payment-refunds")).body.items,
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

// Starts a Pickup and keeps what a later repeat or check needs.
const begin = async (p) => {
  const clientOrderId = randomUUID();
  const { status, body } = await p.start({ clientOrderId });
  assert.equal(status, 201, JSON.stringify(body));
  return { ...body, clientOrderId, checkoutId: checkoutIdOf(body.url), repeat: () => p.start({ clientOrderId }) };
};

// What Stripe says about a Checkout Session now, in the webhook `type`.
const tell = async (p, checkoutId, type) => {
  const checkout = await stripe.checkout.sessions.retrieve(checkoutId, {}, { stripeAccount: p.stripeAccountId });
  return deliver(p.stripeAccountId, `checkout.session.${type}`, checkout);
};
const told = async (...args) => assert.equal((await tell(...args)).status, 200);

// One run of the sweep, `minutes` from now.
const sweepIn = (minutes) =>
  createOnlinePickupExpirySweep({ now: () => new Date(Date.now() + minutes * 60_000) }).runOnce();

const isOver = async (pickup) => {
  const { status, body } = await pickup.repeat();
  assert.deepEqual([status, body.code], [409, "SESSION_CLOSED"]);
};

const isReleased = async (p) => {
  await p.staff.event("order.created");
  assert.equal((await p.sales()).online, 1450);
  assert.equal(stripe.refundsCreated(), 0);
};

// Staff never hear of it, on any screen.
const isInvisible = async (p) => {
  await createTseSweep().runOnce();
  await settle();
  assert.deepEqual(p.staff.events(), []);
  const board = await p.board();
  assert.deepEqual([board.sessions, board.orders, board.recentlyClosed], [[], [], []]);
  assert.deepEqual(await p.sales(), NO_SALES);
};

const NOTHING_ORDERED = { paid: false, latePaymentRefund: null };
const PAID = { paid: true, latePaymentRefund: null };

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
  // The sweeps look across restaurants: leave it only this test's.
  for (const model of [Order, Payment, TableSession]) await model.deleteMany({}).setOptions({ skipTenant: true });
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

test("a guest who cancels ends the Pickup: Stripe takes no money for it any more, and staff never see it", async () => {
  const p = await place();
  const pickup = await begin(p);
  const [first, second] = await Promise.all([p.cancel(pickup.pickupToken), p.cancel(pickup.pickupToken)]);
  for (const res of [first, second, await p.cancel(pickup.pickupToken)]) {
    assert.deepEqual([res.status, res.body], [200, NOTHING_ORDERED]);
  }
  const checkout = await stripe.checkout.sessions.retrieve(pickup.checkoutId, {}, { stripeAccount: p.stripeAccountId });
  assert.equal(checkout.status, "expired");
  await isOver(pickup);
  await told(p, pickup.checkoutId, "expired");
  await isInvisible(p);

  // Trying again is a new Pickup.
  const next = await begin(p);
  assert.notEqual(next.pickupToken, pickup.pickupToken);
  await pay(p, next.url);
  await isReleased(p);
});

test("a Pickup is cancelled only with its own token", async () => {
  const p = await place();
  const pickup = await begin(p);
  const another = await begin(await place());
  assert.deepEqual((await p.cancel(another.pickupToken)).body, NOTHING_ORDERED);
  for (const res of [
    await p.cancel("0".repeat(32)),
    await p.cancel("not-a-token"),
  ]) {
    assert.deepEqual([res.status, res.body.code], [404, "NOT_FOUND"]);
  }
  await pay(p, pickup.url);
  await isReleased(p);
});

test("a guest cancels though the restaurant went inactive or switched pickup off", async () => {
  const p = await place();
  const pickup = await begin(p);
  await Restaurant.updateOne({ _id: p.restaurantId }, { $set: { status: "inactive", pickupEnabled: false } });
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, NOTHING_ORDERED);
});

test("when Stripe cannot be asked, cancelling changes nothing and works later", async () => {
  const p = await place();
  const pickup = await begin(p);
  stripe.failNext("checkout.sessions.expire");
  const failed = await p.cancel(pickup.pickupToken);
  assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
  assert.equal((await pickup.repeat()).body.url, pickup.url);
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, NOTHING_ORDERED);
});

test("a payment that went through before the guest cancelled releases the order, with or without its webhook", async () => {
  const p = await place();
  const pickup = await begin(p);
  await payOnStripe(p, pickup.url);
  const res = await p.cancel(pickup.pickupToken);
  assert.deepEqual([res.status, res.body], [200, PAID]);
  await isReleased(p);
  await told(p, pickup.checkoutId, "completed");
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, PAID);
  await settle();
  assert.deepEqual(p.staff.events().sort(), ["bill.paid", "order.created", "pickup.updated"]);
  await isReleased(p);
});

test("an expired checkout closes the Pickup by itself: nobody returns and no webhook comes", async () => {
  const p = await place();
  const pickup = await begin(p);
  await sweepIn(29);
  assert.equal((await pickup.repeat()).body.url, pickup.url);
  await sweepIn(32);
  await isOver(pickup);
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, NOTHING_ORDERED);
  await isInvisible(p);
});

test("Stripe's webhook about the expired checkout closes the Pickup", async () => {
  const p = await place();
  const pickup = await begin(p);
  await stripe.checkout.sessions.expire(pickup.checkoutId, {}, { stripeAccount: p.stripeAccountId });
  // Stripe tells again when it could not be asked.
  stripe.failNext("checkout.sessions.expire");
  assert.equal((await tell(p, pickup.checkoutId, "expired")).status, 500);
  await told(p, pickup.checkoutId, "expired");
  await told(p, pickup.checkoutId, "expired");
  await isOver(pickup);
  // It is closed now, not only later by the sweep.
  await payOnStripe(p, pickup.url);
  await told(p, pickup.checkoutId, "completed");
  assert.deepEqual((await p.refunds()).map(({ reason }) => reason), ["SESSION_CLOSED"]);
});

test("the sweep releases an order paid just before expiry whose webhook never came", async () => {
  const p = await place();
  const pickup = await begin(p);
  await payOnStripe(p, pickup.url);
  await sweepIn(32);
  await isReleased(p);
  assert.equal((await pickup.repeat()).body.paid, true);
});

test("one Pickup Stripe fails for holds up no other, and is closed on a later run", async () => {
  const p = await place();
  const pickups = [await begin(p), await begin(p), await begin(p)];
  const sweep = createOnlinePickupExpirySweep({ batchSize: 1, now: () => new Date(Date.now() + 32 * 60_000) });
  const { expire } = stripe.checkout.sessions;
  stripe.checkout.sessions.expire = async (id, ...rest) => {
    if (id === pickups[0].checkoutId) throw Object.assign(new Error("down"), { type: "StripeAPIError" });
    return expire(id, ...rest);
  };
  for (let run = 0; run < 3; run += 1) await sweep.runOnce();
  await isOver(pickups[1]);
  await isOver(pickups[2]);
  assert.equal((await pickups[0].repeat()).body.url, pickups[0].url);

  stripe.checkout.sessions.expire = expire;
  for (let run = 0; run < 2; run += 1) await sweep.runOnce();
  await isOver(pickups[0]);
});

test("a Pickup that never got a checkout is closed too, but not one the guest has started again", async () => {
  const p = await place();
  const failedStart = async () => {
    const clientOrderId = randomUUID();
    stripe.failNext("checkout.sessions.create");
    assert.equal((await p.start({ clientOrderId })).status, 502);
    return { repeat: () => p.start({ clientOrderId }) };
  };
  const left = await failedStart();
  await sweepIn(32);
  await isOver(left);

  const resumed = await failedStart();
  // Its first attempt has long expired when the guest repeats it.
  await TableSession.updateOne(
    { restaurantId: p.restaurantId, status: "paying" },
    { $set: { "paymentInProgress.expiresAt": new Date(Date.now() - 60_000) } }
  );
  const [again] = await Promise.all([resumed.repeat(), sweepIn(0)]);
  if (again.status === 200) {
    await sweepIn(0);
    await pay(p, again.body.url);
    await isReleased(p);
  } else {
    await isOver(resumed);
  }
});

test("a delayed payment is waited for, past expiry too, and releases the order when it settles", async () => {
  const p = await place();
  const pickup = await begin(p);
  stripe.processCheckoutSession(pickup.checkoutId);
  await told(p, pickup.checkoutId, "completed");
  await sweepIn(32);
  const cancelled = await p.cancel(pickup.pickupToken);
  assert.deepEqual([cancelled.status, cancelled.body.code], [409, "BILL_PAYING_ONLINE"]);
  // A new clientOrderId now could charge the guest twice.
  await TableSession.updateOne(
    { restaurantId: p.restaurantId, status: "paying" },
    { $set: { "paymentInProgress.expiresAt": new Date(Date.now() - 60_000) } }
  );
  const repeated = await pickup.repeat();
  assert.deepEqual([repeated.status, repeated.body.code], [409, "BILL_PAYING_ONLINE"]);
  await isInvisible(p);

  stripe.completeCheckoutSession(pickup.checkoutId);
  await told(p, pickup.checkoutId, "async_payment_succeeded");
  await isReleased(p);
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, PAID);
});

test("a delayed payment that fails closes the Pickup", async () => {
  const p = await place();
  const pickup = await begin(p);
  stripe.processCheckoutSession(pickup.checkoutId);
  await told(p, pickup.checkoutId, "completed");
  await told(p, pickup.checkoutId, "async_payment_failed");
  await isOver(pickup);
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, NOTHING_ORDERED);
  await isInvisible(p);
});

for (const [who, end] of [
  ["the sweep", async () => sweepIn(32)],
  ["the guest cancelling", async (p, pickup) => assert.deepEqual((await p.cancel(pickup.pickupToken)).body, NOTHING_ORDERED)],
]) {
  test(`a delayed payment whose failure Stripe never told us about is found by ${who}`, async () => {
    const p = await place();
    const pickup = await begin(p);
    stripe.processCheckoutSession(pickup.checkoutId);
    await told(p, pickup.checkoutId, "completed");
    stripe.failDelayedPayment(pickup.checkoutId);
    await end(p, pickup);
    await isOver(pickup);
    assert.equal((await p.status(pickup.pickupToken)).status, "abandoned");
    await isInvisible(p);
  });
}

test("a payment Stripe can still complete is never called failed, whatever its state", async () => {
  const p = await place();
  const pickup = await begin(p);
  stripe.processCheckoutSession(pickup.checkoutId);
  for (const status of ["processing", "requires_action", "requires_confirmation", "requires_capture", "a_status_of_the_future"]) {
    stripe.changeCheckoutIntent(pickup.checkoutId, { status });
    await sweepIn(32);
    const cancelled = await p.cancel(pickup.pickupToken);
    assert.deepEqual([cancelled.status, cancelled.body.code], [409, "BILL_PAYING_ONLINE"], status);
    assert.equal((await p.status(pickup.pickupToken)).status, "awaiting_payment", status);
  }
  await pay(p, pickup.url);
  await isReleased(p);
});

test("when Stripe cannot say whether a delayed payment failed, the Pickup waits", async () => {
  const p = await place();
  const pickup = await begin(p);
  stripe.processCheckoutSession(pickup.checkoutId);
  stripe.failDelayedPayment(pickup.checkoutId);
  const { retrieve } = stripe.checkout.sessions;
  stripe.checkout.sessions.retrieve = async (id, params, options) => {
    if (params?.expand) throw Object.assign(new Error("down"), { type: "StripeAPIError" });
    return retrieve(id, params, options);
  };
  const failed = await p.cancel(pickup.pickupToken);
  assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
  await sweepIn(32);
  assert.equal((await p.status(pickup.pickupToken)).status, "awaiting_payment");
  stripe.checkout.sessions.retrieve = retrieve;
  await sweepIn(32);
  assert.equal((await p.status(pickup.pickupToken)).status, "abandoned");
});

test("repeating an order whose checkout is paid answers as paid and releases it, though the webhook is late", async () => {
  const p = await place();
  const pickup = await begin(p);
  await payOnStripe(p, pickup.url);
  for (let turn = 0; turn < 2; turn += 1) {
    const { status, body } = await pickup.repeat();
    assert.deepEqual([status, body.paid, body.url, body.pickupToken], [200, true, null, pickup.pickupToken]);
  }
  await isReleased(p);
  await told(p, pickup.checkoutId, "completed");
  await isReleased(p);
});

test("repeating an order whose payment is still processed says so, and one whose payment failed is over", async () => {
  const p = await place();
  const pickup = await begin(p);
  stripe.processCheckoutSession(pickup.checkoutId);
  const processing = await pickup.repeat();
  assert.deepEqual([processing.status, processing.body.code], [409, "BILL_PAYING_ONLINE"]);
  // Nobody is told to pay again only because Stripe stopped answering half way.
  stripe.failNext("checkout.sessions.expire");
  assert.equal((await pickup.repeat()).body.code, "BILL_PAYING_ONLINE");
  stripe.failDelayedPayment(pickup.checkoutId);
  await isOver(pickup);
});

test("repeating an order the guest has not paid gives the same checkout, also when Stripe cannot be asked", async () => {
  const p = await place();
  const pickup = await begin(p);
  const same = async () => {
    const { status, body } = await pickup.repeat();
    assert.deepEqual([status, body.url, body.paid], [200, pickup.url, false]);
  };
  await same();
  stripe.setDown(true);
  await same();
  stripe.setDown(false);
  await pay(p, pickup.url);
  await isReleased(p);
});

test("the first request asks Stripe only for the checkout", async () => {
  const p = await place();
  await begin(p);
  assert.deepEqual(stripe.calls.map(([op]) => op), ["checkout.sessions.create"]);
});

test("money that arrives after the Pickup closed is given back once, listed for the owner, and never releases the order", async () => {
  const p = await place();
  const pickup = await begin(p);
  await p.cancel(pickup.pickupToken);
  await payOnStripe(p, pickup.url);
  // Stripe fails the refund first; it tells us again.
  stripe.failNext("refunds.create");
  assert.equal((await tell(p, pickup.checkoutId, "completed")).status, 500);
  await Promise.all([1, 2, 3].map(() => told(p, pickup.checkoutId, "completed")));
  await told(p, pickup.checkoutId, "async_payment_succeeded");
  await sweepIn(32);

  assert.equal(stripe.refundsCreated(), 1);
  const [refund, ...more] = await p.refunds();
  assert.deepEqual(more, []);
  assert.deepEqual(
    [refund.reason, refund.amountCents, refund.kind, refund.pickupNumber, refund.guestName],
    ["SESSION_CLOSED", 1450, "pickup", null, "Ada"]
  );
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, {
    paid: false,
    latePaymentRefund: { amountCents: 1450, refundedAt: refund.refundedAt },
  });
  // The guest's status page says so too.
  const { status, latePaymentRefund, closedAt } = await p.status(pickup.pickupToken);
  assert.deepEqual([status, latePaymentRefund], ["abandoned", { amountCents: 1450, refundedAt: refund.refundedAt }]);
  assert.ok(closedAt);
  await isOver(pickup);
  await settle();
  assert.deepEqual(p.staff.events(), ["online_payment.refunded"]);
  assert.deepEqual((await p.board()).recentlyClosed, []);
  assert.deepEqual(await p.sales(), NO_SALES);
});

// Released or refunded, never neither and never both.
const endedOnce = async (p, what) => {
  await settle();
  const released = p.staff.events().filter((name) => name === "order.created").length;
  const refunds = (await p.refunds()).length;
  assert.equal(released + refunds, 1, `${what}: released ${released}, refunded ${refunds}`);
  assert.equal(stripe.refundsCreated(), refunds, what);
  const sales = await p.sales();
  assert.deepEqual([sales.history, sales.online, sales.itemsSold], released ? [1, 1450, 2] : [0, 0, 0], what);
  // A released Pickup is still open to be worked.
  assert.deepEqual((await p.board()).sessions.map(({ status }) => status), released ? ["open"] : [], what);
  return released ? "released" : "refunded";
};

const shuffled = (list) =>
  list.map((item) => [Math.random(), item]).sort(([a], [b]) => a - b).map(([, item]) => item);

test("a guest who paid gets the order, however webhooks, cancel, the sweep and a repeat race", async () => {
  for (let round = 0; round < 12; round += 1) {
    stripe = createFakeStripe();
    setStripeClient(stripe);
    const p = await place();
    const pickup = await begin(p);
    await payOnStripe(p, pickup.url);
    const racers = shuffled([
      ["completed", () => tell(p, pickup.checkoutId, "completed")],
      ["completed again", () => tell(p, pickup.checkoutId, "completed")],
      ["cancel", () => p.cancel(pickup.pickupToken)],
      ["sweep", () => sweepIn(32)],
      ["repeat", () => pickup.repeat()],
      ["status page", () => request(app).get(`/api/v1/pickups/${pickup.pickupToken}`)],
    ]);
    const what = racers.map(([name]) => name).join(", ");
    const answers = await Promise.all(racers.map(([, race]) => race()));
    for (const { status, body } of answers.filter((answer) => answer.status)) {
      assert.equal(status, 200, `${what}: ${JSON.stringify(body)}`);
    }
    assert.equal(await endedOnce(p, what), "released");
    assert.deepEqual((await p.cancel(pickup.pickupToken)).body, PAID, what);
  }
});

test("money that arrives in the moment the Pickup closes is either the order's or given back", async () => {
  for (let round = 0; round < 16; round += 1) {
    stripe = createFakeStripe();
    setStripeClient(stripe);
    const p = await place();
    const pickup = await begin(p);
    // Worse than Stripe: the payment lands after Stripe said it was expired.
    const { expire } = stripe.checkout.sessions;
    let webhook;
    stripe.checkout.sessions.expire = async (...args) => {
      const expired = await expire(...args);
      if (!webhook) {
        await payOnStripe(p, pickup.url);
        webhook = tell(p, pickup.checkoutId, "completed");
        await new Promise((resolve) => setTimeout(resolve, round * 5));
      }
      return expired;
    };
    const [ended] = await Promise.all([round % 2 ? p.cancel(pickup.pickupToken) : sweepIn(32), pickup.repeat()]);
    if (round % 2) assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.equal((await webhook).status, 200);
    const end = await endedOnce(p, `round ${round}`);
    const { body } = await p.cancel(pickup.pickupToken);
    assert.deepEqual([body.paid, Boolean(body.latePaymentRefund)], end === "released" ? [true, false] : [false, true]);
  }
});

test("staff still work a paid Pickup after the guest's page calls cancel", async () => {
  const p = await place();
  const pickup = await begin(p);
  await pay(p, pickup.url);
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, PAID);
  const { order } = await p.staff.event("order.created");
  for (const status of ["accepted", "preparing", "ready", "served"]) {
    const moved = await p.staff.ask("order.status", { orderId: order._id, status });
    assert.equal(moved.ok, true, JSON.stringify(moved));
  }
  await p.staff.event("session.closed");
  assert.deepEqual((await p.cancel(pickup.pickupToken)).body, PAID);
});
