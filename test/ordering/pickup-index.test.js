process.env.JWT_SECRET = "test-secret-pickup-index";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { migrateSessionTableIndex } from "../../src/db/migrateSessionTableIndex.js";
import { generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import Order from "../../src/modules/ordering/order.model.js";
import OnlinePaymentRefund from "../../src/modules/payments/onlinePaymentRefund.model.js";
import { createOnlinePickupExpirySweep } from "../../src/jobs/onlinePickupExpirySweep.js";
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
import { createFakeFiskaly } from "../support/fakeFiskaly.js";
import { createFakeStripe } from "../support/fakeStripe.js";
import { checkoutIdOf, connectSocket, LEGAL, sendStripeEvent, settle, startServer } from "../support/orderingServer.js";

// The index that allowed one open session per table before Pickups existed
// counts all open Pickups as the same table (README, Migrations). While it is
// there no Pickup may be started, and one paid all the same is never taken for
// a bill that was paid already.

const WEBHOOK_SECRET = "whsec_pickup_index_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_pickup_index",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: "https://guest.example.com",
  STRIPE_APPLICATION_FEE_BPS: "0",
};

let live;
let stripe;
const realRequestSigning = signing.requestSigning;

// A restaurant that takes counter and online Pickups, with a table, a pizza
// (10.00 €) and a staff screen connected.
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
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const token = generateToken(owner);
  const { app, request, port } = live;
  const items = [{ productId: String(pizza._id), quantity: 1 }];
  const staff = await connectSocket(port, token);
  const tell = async (type, object) =>
    sendStripeEvent({ agent: request(app), stripe, secret: WEBHOOK_SECRET, account: stripeAccountId, type, object });
  return {
    restaurantId,
    staff,
    tell,
    api: (method, path, body) => request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body),
    orderAtTable: () => staff.ask("order.create", { clientOrderId: randomUUID(), items, tableId: String(table._id) }),
    enter: () => staff.ask("order.create", { clientOrderId: randomUUID(), items, pickup: {} }),
    availability: async () => (await request(app).get(`/api/v1/r/${slug}/pickup`)).body,
    start: (clientOrderId = randomUUID()) =>
      request(app).post(`/api/v1/r/${slug}/pickups`).send({ clientOrderId, guestName: "Ada", items }),
    status: async ({ pickupToken }) => (await request(app).get(`/api/v1/pickups/${pickupToken}`)).body,
    cancel: ({ pickupToken }) => request(app).post(`/api/v1/pickups/${pickupToken}/cancel`),
    payOnStripe: ({ url }) => stripe.completeCheckoutSession(checkoutIdOf(url)),
    // Stripe's webhook about the online Pickup's checkout as it is now.
    tellAbout: async ({ url }) =>
      tell(
        "checkout.session.completed",
        await stripe.checkout.sessions.retrieve(checkoutIdOf(url), {}, { stripeAccount: stripeAccountId })
      ),
    lateRefunds: async () =>
      (await request(app).get("/api/v1/restaurant/online-payment-refunds").set("Authorization", `Bearer ${token}`)).body.items,
  };
};

const begin = async (p) => {
  const started = await p.start();
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return started.body;
};

// An older version of the API starts and makes its index again.
const oldVersionStarts = () =>
  TableSession.collection.createIndex({ tableId: 1 }, { unique: true, partialFilterExpression: { status: "open" } });

test.before(async () => {
  live = await startServer([Payment, TableSession, Order]);
}, { timeout: 180000 });

test.beforeEach(async () => {
  for (const model of [Order, Payment, TableSession]) await model.deleteMany({}).setOptions({ skipTenant: true });
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: createFakeFiskaly().fetch }));
  signing.requestSigning = async () => {};
});

test.afterEach(async () => {
  await TableSession.deleteMany({}).setOptions({ skipTenant: true });
  await migrateSessionTableIndex();
  for (const name of Object.keys(STRIPE_ENV)) delete process.env[name];
  setStripeClient(null);
  setFiskalyClient(null);
  signing.requestSigning = realRequestSigning;
});

test.after(() => live?.stop());

test("while the old index exists nobody can start a Pickup, so nobody pays for one; after the migration they can, without a restart", async (t) => {
  const p = await place();
  // Servers that took Pickups a minute ago notice it too.
  assert.deepEqual(await p.availability(), { available: true, reason: null, nextOpensAt: null });
  await oldVersionStarts();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });

  for (let turn = 0; turn < 2; turn += 1) {
    const { ok, error } = await p.enter();
    assert.deepEqual([ok, error.code], [false, "PICKUP_UNAVAILABLE"]);
    const online = await p.start();
    assert.deepEqual([online.status, online.body.code], [409, "PICKUP_UNAVAILABLE"]);
    assert.deepEqual(await p.availability(), { available: false, reason: "PICKUP_UNAVAILABLE", nextOpensAt: null });
  }
  assert.equal(stripe.checkoutSessionsCreated(), 0);
  assert.equal(await TableSession.countDocuments({ restaurantId: p.restaurantId }), 0);
  // The table's index is still what it was made for.
  assert.equal((await p.orderAtTable()).ok, true);

  await migrateSessionTableIndex();
  for (let turn = 0; turn < 2; turn += 1) {
    assert.equal((await p.enter()).ok, true);
    await begin(p);
  }
  assert.equal((await p.availability()).available, true);
});

test("a second counter Pickup entered before the server noticed the old index is refused as clearly", async () => {
  const p = await place();
  assert.equal((await p.enter()).ok, true);
  await oldVersionStarts();
  const { error } = await p.enter();
  assert.equal(error.code, "PICKUP_UNAVAILABLE");
  // Now it knows.
  assert.equal((await p.availability()).reason, "PICKUP_UNAVAILABLE");
});

test("a checkout that Stripe failed to make is not made while the old index exists", async (t) => {
  const p = await place();
  const clientOrderId = randomUUID();
  stripe.failNext("checkout.sessions.create");
  assert.equal((await p.start(clientOrderId)).status, 502);
  await oldVersionStarts();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  const refused = await p.start(clientOrderId);
  assert.deepEqual([refused.status, refused.body.code], [409, "PICKUP_UNAVAILABLE"]);
  await migrateSessionTableIndex();
  assert.equal((await p.start(clientOrderId)).status, 200);
});

test("an online Pickup that cannot be released is not given back: Stripe tells again, and after the migration the order is placed", async () => {
  const p = await place();
  const first = await begin(p);
  const second = await begin(p);
  await oldVersionStarts();
  p.payOnStripe(first);
  assert.equal((await p.tellAbout(first)).status, 200);
  await p.staff.event("order.created");

  p.payOnStripe(second);
  for (let delivery = 0; delivery < 2; delivery += 1) {
    assert.equal((await p.tellAbout(second)).status, 500);
  }
  assert.equal(stripe.refundsCreated(), 0);
  assert.deepEqual(await p.lateRefunds(), []);
  assert.equal((await p.status(second)).status, "awaiting_payment");

  await migrateSessionTableIndex();
  assert.equal((await p.tellAbout(second)).status, 200);
  assert.equal((await p.status(second)).status, "pending");
  await settle();
  assert.equal(p.staff.events().filter((name) => name === "order.created").length, 2);
  assert.equal(stripe.refundsCreated(), 0);
});

test("a card authorized for a Pickup that cannot be released is neither charged nor let go until it can", async () => {
  const p = await place();
  const reader = await p.api("post", "/restaurant/card-readers/simulated", { name: "Bar" });
  const { sessionId } = (await p.enter()).data.order;
  const started = await p.api("post", `/sessions/${sessionId}/card-reader-payment`, { readerId: reader.body.id, expectedTotalCents: 1000 });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal((await p.enter()).ok, true);
  await oldVersionStarts();
  await p.api("post", `/sessions/${sessionId}/card-reader-payment/test-card`, { card: "APPROVED" });
  const intentId = stripe.calls.filter(([op]) => op === "terminal.readers.processPaymentIntent").at(-1)[2].payment_intent;
  const authorized = () => p.tell("payment_intent.amount_capturable_updated", stripe.paymentIntent(intentId));

  assert.equal((await authorized()).status, 500);
  assert.equal(stripe.paymentIntent(intentId).status, "requires_capture");
  await migrateSessionTableIndex();
  assert.equal((await authorized()).status, 200);
  assert.equal(stripe.captures(), 1);
  await p.staff.event("bill.paid", (data) => data.sessionId === sessionId);
});

test("a guest cancels an unpaid Pickup also while the old index exists and another one is open", async () => {
  const p = await place();
  const [open, unpaid] = [await begin(p), await begin(p)];
  await oldVersionStarts();
  p.payOnStripe(open);
  assert.equal((await p.tellAbout(open)).status, 200);
  const cancelled = await p.cancel(unpaid);
  assert.deepEqual([cancelled.status, cancelled.body], [200, { paid: false, latePaymentRefund: null }]);
  assert.equal((await p.status(unpaid)).status, "abandoned");
});

// What the version before this one left behind: it took the old index for a
// paid bill, gave the money back and let the Pickup wait.
const refundedButWaiting = async (p) => {
  const pickup = await begin(p);
  p.payOnStripe(pickup);
  const session = await TableSession.findOne({ restaurantId: p.restaurantId, "pickup.token": pickup.pickupToken }).lean();
  await OnlinePaymentRefund.create({
    restaurantId: p.restaurantId,
    sessionId: session._id,
    checkoutSessionId: checkoutIdOf(pickup.url),
    paymentIntentId: "pi_given_back",
    amountCents: 1000,
    reason: "BILL_ALREADY_PAID",
    refundedAt: new Date("2026-12-30T12:00:00.000Z"),
  });
  return pickup;
};
const GIVEN_BACK = { amountCents: 1000, refundedAt: "2026-12-30T12:00:00.000Z" };

for (const [what, happens] of [
  ["the guest looks", async () => {}],
  ["Stripe tells again", async (p, pickup) => assert.equal((await p.tellAbout(pickup)).status, 200)],
  ["the guest cancels", async (p, pickup) =>
    assert.deepEqual((await p.cancel(pickup)).body, { paid: false, latePaymentRefund: GIVEN_BACK })],
  ["its checkout expires", () =>
    createOnlinePickupExpirySweep({ now: () => new Date(Date.now() + 32 * 60_000) }).runOnce()],
]) {
  test(`a Pickup whose payment was given back is over once ${what}, and shows the money`, async () => {
    const p = await place();
    const pickup = await refundedButWaiting(p);
    await happens(p, pickup);
    // Without the status read's own help, except when that is what happens.
    if (what !== "the guest looks") {
      assert.equal(await TableSession.countDocuments({ restaurantId: p.restaurantId, status: "closed" }), 1);
    }
    const { status, latePaymentRefund, closedAt, pickupNumber } = await p.status(pickup);
    assert.deepEqual([status, latePaymentRefund, pickupNumber], ["abandoned", GIVEN_BACK, null]);
    assert.ok(closedAt);
    assert.equal(stripe.refundsCreated(), 0);
    await settle();
    assert.deepEqual(p.staff.events(), []);
  });
}
