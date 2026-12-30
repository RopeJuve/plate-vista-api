process.env.JWT_SECRET = "test-secret-stripe-refund";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateTableToken, generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import { createRefundSweep } from "../../src/jobs/refundSweep.js";
import { createTseSweep } from "../../src/jobs/tseSweep.js";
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

// A Pickup paid online or on a Card Reader is refunded to the card through
// Stripe (#162, ADR-0012). Whatever the order of answers, timeouts, webhooks,
// sweeps and retries, the money goes back once and is never called refunded
// when Stripe did not accept it.

const WEBHOOK_SECRET = "whsec_stripe_refund_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_stripe_refund",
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

// A restaurant that takes Pickups online and on a Card Reader, with a pizza
// (10.00 €, kitchen) and a beer (4.50 €, bar), and a staff screen connected.
const place = async () => {
  const suffix = randomUUID().slice(0, 8);
  const slug = `r-${suffix}`;
  const stripeAccountId = `acct_${suffix}`;
  const restaurant = await Restaurant.create({
    name: `R${suffix}`,
    slug,
    legal: LEGAL,
    pickupEnabled: true,
    payoutAccount: { stripeAccountId, chargesEnabled: true, detailsSubmitted: true },
  });
  const restaurantId = restaurant._id;
  await setupTse(restaurantId);
  const tokens = {};
  for (const position of ["owner", "admin", "bar", "kitchen"]) {
    tokens[position] = generateToken(
      await Employee.create({
        restaurantId,
        employee: `${position}-${suffix}`,
        email: `${position}-${suffix}@example.com`,
        password: "x".repeat(60),
        position,
        role: position === "bar" ? "staff" : position,
      })
    );
  }
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", vatRate: "REDUCED_1", position: 1 });
  const drinks = await Category.create({ restaurantId, name: "drinks", station: "bar", vatRate: "NORMAL", position: 2 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: drinks._id, inStock: true });
  const some = (quantities) =>
    Object.entries(quantities).map(([name, quantity]) => ({ productId: String({ pizza, beer }[name]._id), quantity }));
  const pizzaAndBeer = some({ pizza: 1, beer: 1 });
  const as = (token) => (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
  const api = as(tokens.owner);
  const staff = await connect(tokens.bar);

  // A guest pays 14.50 €, or for `items`, on Stripe Checkout.
  const paidOnline = async ({ beforeWebhook = () => {}, items = pizzaAndBeer } = {}) => {
    const started = await request(app)
      .post(`/api/v1/r/${slug}/pickups`)
      .send({ clientOrderId: randomUUID(), guestName: "Ada", items });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const checkoutId = started.body.url.split("/").at(-1);
    stripe.completeCheckoutSession(checkoutId);
    const checkout = await stripe.checkout.sessions.retrieve(checkoutId, {}, { stripeAccount: stripeAccountId });
    beforeWebhook();
    assert.equal((await deliver(stripeAccountId, "checkout.session.completed", checkout)).status, 200);
    return { sessionId: checkout.metadata.sessionId, paymentIntentId: checkout.payment_intent };
  };

  // Staff enter it at the counter and the guest taps a card for 14.50 €, or for `items`.
  let readerId;
  const paidOnReader = async ({ items = pizzaAndBeer, totalCents = 1450 } = {}) => {
    readerId ??= (await api("post", "/restaurant/card-readers/simulated", { name: "Bar" })).body.id;
    const entered = await staff.ask("order.create", { clientOrderId: randomUUID(), items, pickup: {} });
    assert.equal(entered.ok, true, JSON.stringify(entered));
    const { sessionId } = entered.data.order;
    const started = await api("post", `/sessions/${sessionId}/card-reader-payment`, { readerId, expectedTotalCents: totalCents });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const paymentIntentId = stripe.calls.filter(([op]) => op === "terminal.readers.processPaymentIntent").at(-1)[2].payment_intent;
    await api("post", `/sessions/${sessionId}/card-reader-payment/test-card`, { card: "APPROVED" });
    const paid = await deliver(stripeAccountId, "payment_intent.amount_capturable_updated", stripe.paymentIntent(paymentIntentId));
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    return { sessionId, paymentIntentId };
  };

  const bill = async (sessionId) => (await api("get", `/sessions/${sessionId}/bill`)).body;
  return {
    restaurantId,
    stripeAccountId,
    tokens,
    staff,
    as,
    api,
    some,
    paidOnline,
    paidOnReader,
    bill,
    refund: (sessionId, body = {}) =>
      api("post", `/sessions/${sessionId}/refunds`, { reason: "Oven broke", clientRefundId: randomUUID(), ...body }),
    retry: (sessionId, refundId, token = tokens.owner) => as(token)("post", `/sessions/${sessionId}/refunds/${refundId}/retry`),
    attention: async (token = tokens.owner) => as(token)("get", "/restaurant/refunds/attention"),
    // What the guest has got back at Stripe, in cents.
    sentBack: () =>
      stripe
        .refundsOn(stripeAccountId)
        .filter(({ status }) => status === "succeeded")
        .reduce((sum, { amount }) => sum + amount, 0),
    // Stripe tells us about a refund, as it is now.
    tell: (refund, type = refund.status === "failed" ? "refund.failed" : "refund.updated", account = stripeAccountId) =>
      deliver(account, type, refund),
    guestBill: async (sessionId) =>
      (await as(generateTableToken({ restaurantId, tableId: "", sessionId }))("get", `/sessions/${sessionId}/bill`)).body,
    sales: async () => (await api("get", "/statistics/sales")).body.totalCents,
    byMethod: async () => (await api("get", "/statistics/sales/payment-methods")).body.flatMap(({ methods }) => methods),
  };
};

const MINUTE = 60_000;
// The background job, `minutes` from now.
const sweep = (minutes = 0) => createRefundSweep({ now: () => new Date(Date.now() + minutes * MINUTE) }).runOnce();
const sign = () => createTseSweep().runOnce();
// How many transactions the TSE finished. A paid Pickup has 2, a refunded one 4.
const signed = async () => {
  await sign();
  return fiskaly.allTss().flatMap((tss) => [...tss.transactions.values()].filter((tx) => tx.state === "FINISHED")).length;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

// The Refund took effect, exactly once.
const assertRefunded = async (p, sessionId) => {
  const bill = await p.bill(sessionId);
  assert.deepEqual([bill.totalCents, bill.session.refundedCents, bill.session.status], [0, 1450, "closed"]);
  assert.deepEqual(bill.refunds.map(({ status }) => status), ["done"]);
  assert.equal(p.sentBack(), 1450);
  assert.equal(await p.sales(), 0);
  assert.equal(await signed(), 4);
  await settle();
  assert.equal(p.staff.events().filter((name) => name === "bill.refunded").length, 1);
  assert.deepEqual((await p.attention()).body.items, []);
};

// Nothing happened to the Pickup: the kitchen goes on and nothing is signed for it.
const assertUntouched = async (p, sessionId) => {
  const bill = await p.bill(sessionId);
  assert.deepEqual([bill.totalCents, bill.session.refundedCents, bill.session.status], [1450, 0, "open"]);
  assert.deepEqual(bill.orders[0].tickets.map(({ status }) => status), ["pending", "pending"]);
  assert.equal(await p.sales(), 1450);
  assert.equal(await signed(), 2);
  await settle();
  assert.equal(p.staff.events().includes("bill.refunded"), false);
};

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
  // The sweeps look across restaurants: leave them only this test's.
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

for (const [method, pay] of [["ONLINE", "paidOnline"], ["CARD_READER", "paidOnReader"]]) {
  test(`a Pickup paid by ${method} is refunded in full to the card, on the restaurant's own account`, async () => {
    const p = await place();
    const { sessionId, paymentIntentId } = await p[pay]();
    const res = await p.refund(sessionId);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(
      [res.body.status, res.body.method, res.body.amountCents, res.body.pendingReason, res.body.failure],
      ["done", method, 1450, null, null]
    );
    const [[, params, options]] = stripe.calls.filter(([op]) => op === "refunds.create");
    assert.deepEqual(
      [params.payment_intent, params.amount, params.refund_application_fee, options.stripeAccount],
      [paymentIntentId, 1450, true, p.stripeAccountId]
    );
    await assertRefunded(p, sessionId);
  });
}

const refundsMade = (p) => stripe.refundsOn(p.stripeAccountId);
const FAILED = { status: "failed", failure_reason: "expired_or_canceled_card" };

test("no platform fee was taken: none is asked back, which Stripe would refuse", async () => {
  process.env.STRIPE_APPLICATION_FEE_BPS = "0";
  const p = await place();
  const { sessionId } = await p.paidOnline();
  assert.equal((await p.refund(sessionId)).body.status, "done");
  assert.equal("refund_application_fee" in stripe.calls.find(([op]) => op === "refunds.create")[1], false);
  await assertRefunded(p, sessionId);
});

test("an online Payment that does not know its PaymentIntent is refunded all the same", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline({ beforeWebhook: () => stripe.failNext("checkout.sessions.retrieve") });
  assert.equal((await p.refund(sessionId)).body.status, "done");
  await assertRefunded(p, sessionId);
});

test("while Stripe works on it nothing happens to the Pickup; its webhook completes it", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.nextRefund({ status: "pending", pending_reason: "processing" });
  const { status, body } = await p.refund(sessionId);
  assert.deepEqual(
    [status, body.status, body.pendingReason, body.refundedAt, body.signature],
    [201, "pending", "PROCESSING", null, null]
  );
  assert.deepEqual((await p.staff.event("refund.updated")).refund, body);
  await assertUntouched(p, sessionId);
  assert.deepEqual((await p.guestBill(sessionId)).refunds, []);
  assert.equal((await request(app).get(`/api/v1/refund-receipts/${body.receiptToken}`)).status, 404);
  assert.deepEqual((await p.attention()).body.items.map(({ id }) => id), [body.id]);
  // It has its items: nobody can refund them a second time meanwhile.
  assert.equal((await p.refund(sessionId)).body.code, "NOTHING_TO_REFUND");

  const [made] = refundsMade(p);
  const succeeded = stripe.changeRefund(made.id, { status: "succeeded", pending_reason: undefined });
  for (let i = 0; i < 2; i += 1) assert.equal((await p.tell(succeeded)).status, 200);
  await assertRefunded(p, sessionId);
});

test("without its webhook, the sweep completes one that Stripe finished", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnReader();
  stripe.nextRefund({ status: "pending", pending_reason: "insufficient_funds" });
  assert.equal((await p.refund(sessionId)).body.pendingReason, "INSUFFICIENT_BALANCE");
  await sweep(5);
  await assertUntouched(p, sessionId);
  stripe.changeRefund(refundsMade(p)[0].id, { status: "succeeded" });
  await sweep(60);
  await assertRefunded(p, sessionId);
});

for (const [when, later] of [["soon", () => {}], ["a day later, when Stripe forgot the key", () => stripe.forgetIdempotencyKeys()]]) {
  test(`Stripe refunded but its reply was lost: it is found ${when}, never sent again`, async () => {
    const p = await place();
    const { sessionId } = await p.paidOnline();
    stripe.loseReply("refunds.create");
    const { body } = await p.refund(sessionId);
    assert.deepEqual([body.status, body.pendingReason, body.failure], ["pending", "UNCONFIRMED", null]);
    await assertUntouched(p, sessionId);
    later();
    // Not its turn yet, then it is; and the owner looks too.
    await sweep();
    assert.equal((await p.bill(sessionId)).refunds[0].status, "pending");
    await Promise.all([sweep(5), p.retry(sessionId, body.id), sweep(5)]);
    await sweep(500);
    assert.equal(refundsMade(p).length, 1);
    await assertRefunded(p, sessionId);
  });
}

test("Stripe is down: the refund waits and is sent once when Stripe is back", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.setDown(true);
  const clientRefundId = randomUUID();
  assert.equal((await p.refund(sessionId, { clientRefundId })).body.pendingReason, "UNCONFIRMED");
  await sweep(5);
  stripe.setDown(false);
  await assertUntouched(p, sessionId);
  const again = await p.refund(sessionId, { clientRefundId });
  assert.deepEqual([again.status, again.body.status], [200, "pending"]);
  await sweep(60);
  await sweep(500);
  assert.equal(refundsMade(p).length, 1);
  await assertRefunded(p, sessionId);
});

for (const [moment, op] of [["before asking Stripe for the money", "refunds.list"], ["after Stripe sent the money", "refunds.create"]]) {
  test(`a server that stops ${moment} is taken over by the sweep, and changes nothing if it wakes up`, async () => {
    const p = await place();
    const { sessionId } = await p.paidOnline();
    let wakeUp;
    const stopped = new Promise((resolve) => {
      stripe.afterNext(op, () => {
        resolve();
        return new Promise((done) => {
          wakeUp = done;
        });
      });
    });
    const answer = p.refund(sessionId).then((res) => res);
    await stopped;
    // Somebody is still at it.
    await sweep(1);
    assert.equal((await p.bill(sessionId)).refunds[0].status, "pending");
    await sweep(3);
    await assertRefunded(p, sessionId);
    wakeUp();
    assert.equal((await answer).body.status, "done");
    assert.equal(refundsMade(p).length, 1);
    await assertRefunded(p, sessionId);
  });
}

test("the webhook comes before Stripe's reply: it is refunded once", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.afterNext("refunds.create", async (made) => {
    assert.equal((await p.tell(made)).status, 200);
  });
  assert.equal((await p.refund(sessionId)).body.status, "done");
  await assertRefunded(p, sessionId);
});

test("Stripe fails it before its first reply arrives: the old reply does not make it done", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.afterNext("refunds.create", async (made) => {
    assert.equal((await p.tell(stripe.changeRefund(made.id, FAILED))).status, 200);
  });
  const { body } = await p.refund(sessionId);
  assert.deepEqual([body.status, body.failure.reason, body.refundedAt], ["failed", "CARD_EXPIRED_OR_CANCELLED", null]);
  await assertUntouched(p, sessionId);
});

test("a refund that fails touches nothing, is listed with its reason, and a retry sends it once", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.nextRefund({ status: "failed", failure_reason: "insufficient_funds" });
  const { status, body: failed } = await p.refund(sessionId);
  assert.deepEqual([status, failed.status, failed.signature, failed.pendingReason], [201, "failed", null, null]);
  assert.deepEqual([failed.failure.reason, failed.failure.message], [
    "INSUFFICIENT_BALANCE", "There was not enough money on the Payout Account for this refund.",
  ]);
  assert.ok(failed.failure.failedAt);
  assert.deepEqual((await p.staff.event("refund.updated")).refund, failed);
  await assertUntouched(p, sessionId);
  await sweep(500);
  assert.equal(refundsMade(p).length, 1);

  assert.deepEqual((await p.attention()).body, {
    items: [{ ...failed, tableNumber: null, kind: "pickup", pickupNumber: 1, guestName: "Ada" }],
  });
  for (const role of ["bar", "kitchen"]) {
    assert.equal((await p.attention(p.tokens[role])).status, 403);
    assert.equal((await p.retry(sessionId, failed.id, p.tokens[role])).status, 403);
  }
  const other = await place();
  assert.deepEqual((await other.attention()).body.items, []);
  assert.equal((await p.retry(sessionId, failed.id, other.tokens.owner)).status, 404);
  assert.equal((await p.retry(sessionId, "nonsense")).status, 404);
  const elsewhere = await p.paidOnline();
  assert.equal((await p.retry(elsewhere.sessionId, failed.id)).status, 404);
  assert.equal((await p.refund(elsewhere.sessionId)).body.status, "done");
  await p.staff.event("session.closed");
  p.staff.messages.length = 0;

  // A double click, by the owner and an admin.
  const answers = await Promise.all([p.retry(sessionId, failed.id), p.retry(sessionId, failed.id, p.tokens.admin), p.retry(sessionId, failed.id)]);
  assert.deepEqual(answers.map((res) => res.status), [200, 200, 200]);
  const after = await p.retry(sessionId, failed.id);
  assert.deepEqual([after.status, after.body.status, after.body.failure], [200, "done", null]);
  assert.deepEqual(refundsMade(p).map((made) => made.status), ["failed", "succeeded", "succeeded"]);
  assert.equal((await p.bill(sessionId)).totalCents, 0);
  await settle();
  assert.equal(p.staff.events().filter((name) => name === "bill.refunded").length, 1);
  assert.deepEqual((await p.attention()).body.items, []);
});

test("Stripe refuses because the money went back outside Plate Vista: failed, also on a retry", async () => {
  const p = await place();
  const { sessionId, paymentIntentId } = await p.paidOnline();
  // The owner used Stripe's own Dashboard.
  const byHand = await stripe.refunds.create({ payment_intent: paymentIntentId }, { stripeAccount: p.stripeAccountId });
  assert.equal((await p.tell(byHand)).status, 200);
  assert.deepEqual((await p.bill(sessionId)).refunds, []);
  const { body } = await p.refund(sessionId);
  assert.deepEqual([body.status, body.failure.reason], ["failed", "ALREADY_REFUNDED"]);
  assert.equal((await p.retry(sessionId, body.id)).body.failure.reason, "ALREADY_REFUNDED");
  await assertUntouched(p, sessionId);
  assert.equal(refundsMade(p).length, 1);
});

test("Stripe fails a refund it had accepted: it stays in effect and signed, and a retry only sends the money again", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  const { body: refund } = await p.refund(sessionId);
  await assertRefunded(p, sessionId);
  const receipt = async () => (await request(app).get(`/api/v1/refund-receipts/${refund.receiptToken}`)).body;
  const signedReceipt = await receipt();
  assert.equal(signedReceipt.signature.status, "SIGNED");

  const bounced = stripe.changeRefund(refundsMade(p)[0].id, FAILED);
  for (let i = 0; i < 2; i += 1) assert.equal((await p.tell(bounced)).status, 200);
  const shown = (await p.staff.event("refund.updated", (data) => data.refund.status === "failed")).refund;
  assert.deepEqual([shown.failure.reason, shown.refundedAt, shown.signature.status], ["CARD_EXPIRED_OR_CANCELLED", refund.refundedAt, "SIGNED"]);
  const { items } = (await p.attention()).body;
  assert.deepEqual(items.map(({ id, status }) => [id, status]), [[refund.id, "failed"]]);

  // The guest is still owed the money, so nothing goes back on sale or is signed.
  const stillInEffect = async () => {
    const bill = await p.bill(sessionId);
    assert.deepEqual([bill.totalCents, bill.session.refundedCents, bill.session.status], [0, 1450, "closed"]);
    assert.deepEqual([await p.sales(), await p.byMethod()], [0, []]);
    assert.equal(await signed(), 4);
    assert.deepEqual(await receipt(), signedReceipt);
  };
  await stillInEffect();
  const [forGuest] = (await p.guestBill(sessionId)).refunds;
  assert.equal(forGuest.status, "failed");
  assert.equal("failure" in forGuest || "reason" in forGuest, false);
  // Its items are not free for another Refund.
  assert.equal((await p.refund(sessionId)).body.code, "NOTHING_TO_REFUND");

  stripe.nextRefund({ status: "pending", pending_reason: "processing" });
  assert.equal((await p.retry(sessionId, refund.id)).body.status, "pending");
  await stillInEffect();
  const again = refundsMade(p)[1];
  // The first failure is delivered once more: it is about an earlier attempt.
  assert.equal((await p.tell(bounced)).status, 200);
  assert.equal((await p.bill(sessionId)).refunds[0].status, "pending");
  assert.equal((await p.tell(stripe.changeRefund(again.id, { status: "succeeded" }))).status, 200);
  assert.equal((await p.tell(bounced)).status, 200);
  assert.equal((await p.bill(sessionId)).refunds[0].refundedAt, refund.refundedAt);
  await stillInEffect();
  await assertRefunded(p, sessionId);
});

test("a refund that bounces before it was signed is still signed, once", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnReader();
  await p.refund(sessionId);
  await p.tell(stripe.changeRefund(refundsMade(p)[0].id, FAILED));
  assert.equal(await signed(), 4);
  assert.equal((await p.bill(sessionId)).refunds[0].status, "failed");
});

test("an old reply about an earlier attempt does not decide a later one", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.nextRefund({ status: "pending", pending_reason: "processing" });
  const { body } = await p.refund(sessionId);
  const [first] = refundsMade(p);
  const succeeded = stripe.changeRefund(first.id, { status: "succeeded" });
  // This webhook reads "succeeded", then its server stalls while the refund
  // fails and the owner has started another attempt.
  stripe.afterNext("refunds.list", async () => {
    assert.equal((await p.tell(stripe.changeRefund(first.id, FAILED))).status, 200);
    stripe.nextRefund({ status: "pending", pending_reason: "processing" });
    assert.equal((await p.retry(sessionId, body.id)).body.status, "pending");
  });
  assert.equal((await p.tell(succeeded)).status, 200);
  assert.equal((await p.bill(sessionId)).refunds[0].status, "pending");
  await assertUntouched(p, sessionId);
});

test("Stripe events about refunds that are not ours change nothing", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  stripe.nextRefund({ status: "pending", pending_reason: "processing" });
  await p.refund(sessionId);
  const [ours] = refundsMade(p);
  const claimed = { ...ours, status: "succeeded" };
  const other = await place();
  for (const answer of [
    // Another connected account, or none, naming our Refund.
    await p.tell(claimed, "refund.updated", other.stripeAccountId),
    await p.tell(claimed, "refund.updated", undefined),
    // Another payment of the same account.
    await p.tell({ ...claimed, payment_intent: "pi_other" }),
    // A Late Payment's, one from the Dashboard, an unknown Refund.
    await p.tell({ ...claimed, metadata: {} }),
    await p.tell({ ...claimed, metadata: null }, "refund.failed"),
    await p.tell({ ...claimed, metadata: { ...ours.metadata, refundId: "a".repeat(24) } }),
    await p.tell({ ...claimed, metadata: { ...ours.metadata, refundId: { $ne: null } } }),
    // Ours, but Stripe itself says that it is still pending.
    await p.tell(claimed),
  ]) {
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
  await assertUntouched(p, sessionId);
});

test("a webhook that cannot read Stripe is answered 500, and works when Stripe sends it again", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  await p.refund(sessionId);
  const bounced = stripe.changeRefund(refundsMade(p)[0].id, FAILED);
  stripe.failNext("refunds.list");
  assert.equal((await p.tell(bounced)).status, 500);
  assert.equal((await p.bill(sessionId)).refunds[0].status, "done");
  assert.equal((await p.tell(bounced)).status, 200);
  assert.equal((await p.bill(sessionId)).refunds[0].status, "failed");
});

test("a new Refund instead of a retry takes the items; the failed one is over", async () => {
  const p = await place();
  for (let round = 0; round < 5; round += 1) {
    const { sessionId, paymentIntentId } = await p.paidOnline();
    stripe.nextRefund({ status: "failed", failure_reason: "declined" });
    const { body: failed } = await p.refund(sessionId);
    // The first round one after the other, then at the same moment.
    const [made, retried] =
      round === 0
        ? [await p.refund(sessionId), await p.retry(sessionId, failed.id)]
        : await Promise.all([p.refund(sessionId), p.retry(sessionId, failed.id)]);
    const [won, lost] = made.status === 201 ? [made, retried] : [retried, made];
    assert.equal(won.body.status, "done", JSON.stringify(won.body));
    assert.deepEqual([lost.status, lost.body.code], [409, "NOTHING_TO_REFUND"]);
    const alive = refundsMade(p).filter((refund) => refund.payment_intent === paymentIntentId && refund.status !== "failed");
    assert.equal(alive.length, 1);
    assert.deepEqual((await p.attention()).body.items, []);
  }
});

test("double clicks and two tabs send the money once", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  const clientRefundId = randomUUID();
  const answers = await Promise.all([
    p.refund(sessionId, { clientRefundId }), p.refund(sessionId, { clientRefundId }), p.refund(sessionId), p.refund(sessionId),
  ]);
  assert.equal(answers.filter((res) => res.status === 201).length, 1, JSON.stringify(answers.map((res) => res.body)));
  assert.ok(answers.filter((res) => res.status === 409).every((res) => res.body.code === "NOTHING_TO_REFUND"));
  assert.equal(refundsMade(p).length, 1);
  await assertRefunded(p, sessionId);
});

test("without Stripe on this server nothing is saved", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline();
  setStripeClient(null);
  delete process.env.STRIPE_SECRET_KEY;
  const res = await p.refund(sessionId);
  assert.deepEqual([res.status, res.body.code], [503, "STRIPE_NOT_CONFIGURED"]);
  assert.deepEqual((await p.bill(sessionId)).refunds, []);
});

// Numbers that look random but are the same on every run.
const dice = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

test("in any order of answers, losses, webhooks, sweeps, retries and new requests, the money goes back once", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    await Promise.all([Order, Payment, Refund].map((model) => model.deleteMany({}).setOptions({ skipTenant: true })));
    const roll = dice(seed);
    const pick = (choices) => choices[Math.floor(roll() * choices.length)];
    const p = await place();
    const { sessionId } = await p.paidOnline();
    let minutes = 0;
    const alive = () => refundsMade(p).filter(({ status }) => status !== "failed");
    const steps = {
      refund: () => p.refund(sessionId),
      retry: async () => {
        const [last] = (await p.bill(sessionId)).refunds.slice(-1);
        if (last) await p.retry(sessionId, last.id);
      },
      sweep: () => sweep((minutes += 400)),
      loseReply: async () => stripe.loseReply("refunds.create"),
      down: async () => stripe.failNext(pick(["refunds.create", "refunds.list", "paymentIntents.retrieve"])),
      slow: async () => stripe.nextRefund({ status: "pending", pending_reason: "processing" }),
      bounce: async () => {
        for (const { id } of alive()) stripe.changeRefund(id, FAILED);
      },
      accept: async () => {
        for (const { id, status } of alive()) if (status === "pending") stripe.changeRefund(id, { status: "succeeded" });
      },
      forget: async () => stripe.forgetIdempotencyKeys(),
      tell: async () => {
        const made = refundsMade(p);
        if (made.length > 0) await p.tell(pick(made));
      },
    };
    const names = Object.keys(steps);
    const history = [];
    for (let i = 0; i < 25; i += 1) {
      const together = [pick(names), pick(names)];
      history.push(together.join("+"));
      await Promise.all(together.map((name) => steps[name]()));
      const why = `seed ${seed}: ${history.join(", ")}`;
      assert.ok(alive().length <= 1, why);
      const { refunds } = await p.bill(sessionId);
      assert.ok(refunds.filter(({ status }) => status !== "failed").length <= 1, why);
    }
    // Everything gets through in the end: the Refund says what Stripe says.
    const why = `seed ${seed}: ${history.join(", ")}`;
    // Several rounds: a loss or a delay from above may still be waiting to happen.
    for (let i = 0; i < 5; i += 1) {
      await steps.sweep();
      await steps.accept();
      for (const made of refundsMade(p)) await p.tell(made);
    }
    const bill = await p.bill(sessionId);
    assert.equal(bill.refunds.some(({ status }) => status === "pending"), false, why);
    assert.equal(bill.refunds.some(({ status }) => status === "done"), p.sentBack() === 1450, why);
    const inEffect = bill.refunds.filter(({ refundedAt }) => refundedAt).length;
    assert.ok(inEffect <= 1, why);
    assert.equal(await signed(), inEffect ? 4 : 2, why);
    fiskaly = createFakeFiskaly();
    setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));
  }
});

// Single items (#163): 3 pizzas and 2 beers, 39.00 €.
const BIG = { pizza: 3, beer: 2 };
const big = (p) => ({ items: p.some(BIG), totalCents: 3900 });

for (const [method, pay] of [["ONLINE", "paidOnline"], ["CARD_READER", "paidOnReader"]]) {
  test(`single items of a Pickup paid by ${method} go back to the card, each Refund with its own amount and fee share`, async () => {
    const p = await place();
    const { sessionId } = await p[pay](big(p));
    assert.equal(await signed(), 2);
    for (const [quantities, amountCents, leftCents] of [[{ beer: 1 }, 450, 3450], [{ pizza: 2, beer: 1 }, 2450, 1000]]) {
      const { status, body } = await p.refund(sessionId, { lines: p.some(quantities) });
      assert.deepEqual([status, body.status, body.amountCents], [201, "done", amountCents], JSON.stringify(body));
      const [, params, options] = stripe.calls.filter(([op]) => op === "refunds.create").at(-1);
      assert.deepEqual([params.amount, params.refund_application_fee, options.stripeAccount], [amountCents, true, p.stripeAccountId]);
      const bill = await p.bill(sessionId);
      assert.deepEqual([bill.session.status, bill.totalCents, bill.session.refundedCents], ["open", leftCents, 3900 - leftCents]);
      assert.deepEqual([p.sentBack(), await p.sales()], [3900 - leftCents, leftCents]);
      assert.deepEqual(await p.byMethod(), [{ method, count: 1, totalCents: leftCents }]);
    }
    assert.equal(await signed(), 6);
    // The rest, without naming it.
    assert.equal((await p.refund(sessionId)).body.amountCents, 1000);
    assert.deepEqual([p.sentBack(), await p.sales(), (await p.bill(sessionId)).session.status], [3900, 0, "closed"]);
    assert.equal(await signed(), 8);
  });
}

test("a pending partial refund reserves only its items; the others can be refunded and it completes later", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline(big(p));
  assert.equal(await signed(), 2);
  stripe.nextRefund({ status: "pending", pending_reason: "processing" });
  const { body: waiting } = await p.refund(sessionId, { lines: p.some({ pizza: 2 }) });
  assert.equal(waiting.status, "pending");
  assert.deepEqual((await p.bill(sessionId)).orders[0].items.map(({ refundedQuantity }) => refundedQuantity), [0, 0]);
  const tooMany = await p.refund(sessionId, { lines: p.some({ pizza: 2 }) });
  assert.deepEqual([tooMany.status, tooMany.body.details], [409, { lines: [{ productId: p.some({ pizza: 1 })[0].productId, quantityLeft: 1 }] }]);
  assert.equal((await p.refund(sessionId)).body.amountCents, 1900);
  assert.deepEqual((await p.bill(sessionId)).orders[0].tickets.map(({ status }) => status), ["pending", "cancelled"]);
  await p.tell(stripe.changeRefund(refundsMade(p)[0].id, { status: "succeeded" }));
  const bill = await p.bill(sessionId);
  assert.deepEqual([bill.session.status, bill.totalCents, bill.session.refundedCents, p.sentBack()], ["closed", 0, 3900, 3900]);
  assert.equal(await signed(), 6);
});

test("a failed partial refund frees its items; a retry is refused once a newer Refund has some of them", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline(big(p));
  const fail = async (quantities) => {
    stripe.nextRefund({ status: "failed", failure_reason: "declined" });
    return (await p.refund(sessionId, { lines: p.some(quantities) })).body;
  };
  const pizzas = await fail({ pizza: 2 });
  const beers = await fail({ beer: 1 });
  assert.deepEqual([pizzas.status, beers.status], ["failed", "failed"]);
  assert.equal((await p.refund(sessionId, { lines: p.some({ pizza: 2 }) })).body.status, "done");
  assert.equal((await p.retry(sessionId, pizzas.id)).body.code, "NOTHING_TO_REFUND");
  assert.deepEqual((await p.attention()).body.items.map(({ id }) => id), [beers.id]);
  assert.equal((await p.retry(sessionId, beers.id)).body.status, "done");
  const bill = await p.bill(sessionId);
  assert.deepEqual([bill.totalCents, bill.session.refundedCents, p.sentBack()], [1450, 2450, 2450]);
});

test("a partial refund that bounces keeps its items; only its own money is sent again", async () => {
  const p = await place();
  const { sessionId } = await p.paidOnline(big(p));
  assert.equal(await signed(), 2);
  const { body: first } = await p.refund(sessionId, { lines: p.some({ pizza: 1 }) });
  await p.refund(sessionId, { lines: p.some({ beer: 2 }) });
  await p.tell(stripe.changeRefund(refundsMade(p)[0].id, FAILED));
  assert.equal((await p.refund(sessionId, { lines: p.some({ pizza: 3 }) })).body.code, "NOTHING_TO_REFUND");
  assert.equal((await p.refund(sessionId)).body.amountCents, 2000);
  assert.equal(p.sentBack(), 2900);
  const again = (await p.retry(sessionId, first.id)).body;
  assert.deepEqual([again.status, again.amountCents, p.sentBack()], ["done", 1000, 3900]);
  assert.equal(await signed(), 8);
});

test("partial refunds in any order and mix: never more than was ordered or paid, and all records agree in the end", async () => {
  const NAMES = Object.keys(BIG);
  for (let seed = 1; seed <= 16; seed += 1) {
    await Promise.all([Order, Payment, Refund].map((model) => model.deleteMany({}).setOptions({ skipTenant: true })));
    const roll = dice(seed);
    const pick = (choices) => choices[Math.floor(roll() * choices.length)];
    const p = await place();
    const { sessionId } = await p[seed % 2 ? "paidOnline" : "paidOnReader"](big(p));
    const nameOf = new Map(NAMES.map((name) => [p.some({ [name]: 1 })[0].productId, name]));
    let minutes = 0;
    const alive = () => refundsMade(p).filter(({ status }) => status !== "failed");
    const partial = (lines) => async () => {
      const res = await p.refund(sessionId, { lines: p.some(lines) });
      assert.ok(res.status === 201 || res.body.code === "NOTHING_TO_REFUND", JSON.stringify(res.body));
    };
    const steps = {
      onePizza: partial({ pizza: 1 }),
      twoPizzas: partial({ pizza: 2 }),
      oneBeer: partial({ beer: 1 }),
      oneOfEach: partial({ pizza: 1, beer: 1 }),
      rest: async () => {
        // Rarely, or nothing is left to mix.
        if (roll() < 0.3) await p.refund(sessionId);
      },
      retry: async () => {
        const { refunds } = await p.bill(sessionId);
        if (refunds.length > 0) await p.retry(sessionId, pick(refunds).id);
      },
      sweep: () => sweep((minutes += 400)),
      sign,
      loseReply: async () => stripe.loseReply("refunds.create"),
      down: async () => stripe.failNext(pick(["refunds.create", "refunds.list", "paymentIntents.retrieve"])),
      slow: async () => stripe.nextRefund({ status: "pending", pending_reason: "processing" }),
      fail: async () => stripe.nextRefund(FAILED),
      bounce: async () => {
        const made = alive();
        if (made.length > 0) stripe.changeRefund(pick(made).id, FAILED);
      },
      accept: async () => {
        for (const { id, status } of alive()) if (status === "pending") stripe.changeRefund(id, { status: "succeeded" });
      },
      forget: async () => stripe.forgetIdempotencyKeys(),
      tell: async () => {
        const made = refundsMade(p);
        if (made.length > 0) await p.tell(pick(made));
      },
    };
    const history = [];
    const check = async () => {
      const why = `seed ${seed}: ${history.join(", ")}`;
      const { refunds } = await p.bill(sessionId);
      const byId = new Map(refunds.map((refund) => [refund.id, refund]));
      const having = refunds.filter(({ status, refundedAt }) => status !== "failed" || refundedAt);
      for (const name of NAMES) {
        const taken = having.flatMap(({ lines }) => lines).filter(({ productId }) => nameOf.get(productId) === name);
        assert.ok(taken.reduce((sum, { quantity }) => sum + quantity, 0) <= BIG[name], `${name}, ${why}`);
      }
      assert.ok(having.reduce((sum, { amountCents }) => sum + amountCents, 0) <= 3900, why);
      const made = alive();
      assert.ok(made.reduce((sum, { amount }) => sum + amount, 0) <= 3900, why);
      assert.equal(new Set(made.map(({ metadata }) => metadata.refundId)).size, made.length, why);
      for (const { amount, metadata } of made) {
        assert.equal(amount, byId.get(metadata.refundId).amountCents, why);
        assert.ok(having.includes(byId.get(metadata.refundId)), `money left for items that are free again, ${why}`);
      }
    };
    const names = Object.keys(steps);
    for (let i = 0; i < 25; i += 1) {
      const together = [pick(names), pick(names), pick(names)];
      history.push(together.join("+"));
      await Promise.all(together.map((name) => steps[name]()));
      await check();
    }
    // Losses and delays from above may still be waiting to happen.
    for (let i = 0; i < 8; i += 1) {
      await steps.sweep();
      await steps.accept();
      for (const made of refundsMade(p)) await p.tell(made);
    }
    history.push("end");
    await check();
    const why = `seed ${seed}: ${history.join(", ")}`;
    const bill = await p.bill(sessionId);
    const total = (refunds) => refunds.reduce((sum, { amountCents }) => sum + amountCents, 0);
    const done = bill.refunds.filter(({ status }) => status === "done");
    const inEffect = bill.refunds.filter(({ refundedAt }) => refundedAt);
    assert.equal(bill.refunds.some(({ status }) => status === "pending"), false, why);
    assert.equal(total(done), p.sentBack(), why);
    const leftCents = 3900 - total(inEffect);
    assert.deepEqual([bill.totalCents, bill.session.refundedCents, bill.session.status], [leftCents, 3900 - leftCents, leftCents ? "open" : "closed"], why);
    assert.equal(await p.sales(), leftCents, why);
    assert.equal((await p.byMethod()).reduce((sum, { totalCents }) => sum + totalCents, 0), leftCents, why);
    // Signed: the sale, and each Refund that took effect once. Corrections may
    // cover several Refunds when these came before the Bestellung was signed.
    for (let i = 0; i < 3; i += 1) await sign();
    const recorded = fiskaly
      .allTss()
      .flatMap((tss) => [...tss.transactions.values()].filter((tx) => tx.state === "FINISHED"))
      .map(({ schema }) => schema.standard_v1);
    const cents = (value) => Math.round(Number(value) * 100);
    const receipts = recorded.filter(({ receipt }) => receipt).map(({ receipt }) => cents(receipt.amounts_per_payment_type[0].amount));
    assert.deepEqual(receipts.sort((a, b) => a - b), [3900, ...inEffect.map(({ amountCents }) => -amountCents)].sort((a, b) => a - b), why);
    const orders = recorded.filter(({ order }) => order).flatMap(({ order }) => order.line_items);
    assert.equal(orders.reduce((sum, line) => sum + Number(line.quantity) * cents(line.price_per_unit), 0), leftCents, why);
    fiskaly = createFakeFiskaly();
    setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));
  }
});
