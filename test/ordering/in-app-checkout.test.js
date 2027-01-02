process.env.JWT_SECRET = "test-secret-in-app-checkout";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateToken } from "../../src/shared/auth.js";
import { capturedLogs, clearCapturedLogs } from "../../src/shared/logger.js";
import { createOnlinePickupExpirySweep } from "../../src/jobs/onlinePickupExpirySweep.js";
import TableSession from "../../src/modules/ordering/session.model.js";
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
import {
  checkoutIdOfSecret,
  connectSocket,
  LEGAL,
  sendStripeEvent,
  settle,
  startServer,
} from "../support/orderingServer.js";

// An online Pickup paid on our own Checkout in the guest app, with Stripe's
// fields in it (#171, ADR-0013). Everything goes over HTTP and the WebSocket,
// as guests, staff and Stripe see it, except the sweep, which has nobody to
// ask for it.

const WEBHOOK_SECRET = "whsec_in_app_checkout_test";
const PUBLISHABLE_KEY = "pk_test_in_app_checkout";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_in_app_checkout",
  STRIPE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: "https://guest.example.com",
  STRIPE_APPLICATION_FEE_BPS: "100",
};

let live;
let app;
let request;
let port;
let stripe;
const realRequestSigning = signing.requestSigning;

// A restaurant that takes online Pickups, with a pizza for 14.50 € and a staff
// screen connected.
const place = async () => {
  const suffix = randomUUID().slice(0, 8);
  const slug = `r-${suffix}`;
  const stripeAccountId = `acct_${suffix}`;
  const { _id: restaurantId } = await Restaurant.create({
    name: `R${suffix}`,
    slug,
    legal: LEGAL,
    pickupEnabled: true,
    payoutAccount: { stripeAccountId, chargesEnabled: true, detailsSubmitted: true },
  });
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
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1450, categoryId: food._id, inStock: true });
  const token = generateToken(owner);
  const items = [{ productId: String(pizza._id), quantity: 1 }];
  return {
    restaurantId,
    slug,
    stripeAccountId,
    staff: await connectSocket(port, token),
    refunds: async () =>
      (await request(app).get("/api/v1/restaurant/online-payment-refunds").set("Authorization", `Bearer ${token}`)).body.items,
    // A guest without any token presses "Pay" in an app with the in-app Checkout.
    start: (body = {}) =>
      request(app)
        .post(`/api/v1/r/${slug}/pickups`)
        .send({ clientOrderId: randomUUID(), guestName: "Ada", items, checkout: "in_app", ...body }),
    pageOf: (pickupToken) => `https://guest.example.com/r/${slug}/pickup/${pickupToken}/checkout`,
  };
};

const read = (pickupToken) => request(app).get(`/api/v1/pickups/${pickupToken}/checkout`);
const statusOf = async (pickupToken) => (await request(app).get(`/api/v1/pickups/${pickupToken}`)).body.status;
const cancel = (pickupToken) => request(app).post(`/api/v1/pickups/${pickupToken}/cancel`);

// Starts a Pickup on the in-app Checkout and keeps what a later check needs.
const begin = async (p) => {
  const clientOrderId = randomUUID();
  const { status, body } = await p.start({ clientOrderId });
  assert.equal(status, 201, JSON.stringify(body));
  return {
    body,
    token: body.pickupToken,
    clientOrderId,
    checkoutId: checkoutIdOfSecret(body.stripeFields.clientSecret),
  };
};

// What Stripe says about a Checkout Session now, in the webhook `type`.
const tell = async (p, checkoutId, type) => {
  const object = await stripe.checkout.sessions.retrieve(checkoutId, {}, { stripeAccount: p.stripeAccountId });
  const delivered = await sendStripeEvent({
    agent: request(app),
    stripe,
    secret: WEBHOOK_SECRET,
    account: p.stripeAccountId,
    type: `checkout.session.${type}`,
    object,
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
};

const callsTo = (op) => stripe.calls.filter(([name]) => name === op);
// How many Checkout Sessions Stripe made: who asks with the same key gets the same one.
const madeAtStripe = () =>
  new Set(callsTo("checkout.sessions.create").map(([, , { idempotencyKey }]) => idempotencyKey)).size;

test.before(async () => {
  live = await startServer([Payment, TableSession, Order]);
  ({ app, request, port } = live);
}, { timeout: 180000 });

test.beforeEach(async () => {
  // The sweep looks across restaurants: leave it only this test's.
  for (const model of [Order, Payment, TableSession]) await model.deleteMany({}).setOptions({ skipTenant: true });
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: createFakeFiskaly().fetch }));
  signing.requestSigning = async () => {};
  clearCapturedLogs();
});

test.afterEach(() => {
  for (const name of Object.keys(STRIPE_ENV)) delete process.env[name];
  setStripeClient(null);
  setFiskalyClient(null);
  signing.requestSigning = realRequestSigning;
});

test.after(() => live?.stop());

test("a guest who asks for the in-app Checkout gets its page and what Stripe's fields need, and Stripe returns them to that page", async () => {
  const p = await place();
  const { status, body } = await p.start();
  assert.equal(status, 201, JSON.stringify(body));
  const { clientSecret, ...fields } = body.stripeFields;
  assert.match(clientSecret, /^cs_test_\w+_secret_\w+$/);
  assert.deepEqual(fields, { stripeAccountId: p.stripeAccountId, publishableKey: PUBLISHABLE_KEY });
  assert.deepEqual([body.url, body.paid, body.totalCents], [p.pageOf(body.pickupToken), false, 1450]);

  const [[, params, options]] = callsTo("checkout.sessions.create");
  assert.equal(options.stripeAccount, p.stripeAccountId);
  assert.deepEqual(
    [params.ui_mode, params.return_url, params.payment_intent_data.application_fee_amount],
    ["elements", p.pageOf(body.pickupToken), 15]
  );
  // Guests pay in euros, whatever the restaurant's Stripe settings say.
  assert.deepEqual(params.adaptive_pricing, { enabled: false });
});

test("the same order id answers the same Checkout, whichever kind it was started as and whichever the repeat asks for", async () => {
  const p = await place();
  const inApp = await begin(p);
  const again = await p.start({ clientOrderId: inApp.clientOrderId });
  assert.deepEqual([again.status, again.body], [200, inApp.body]);
  // An app that knows nothing of it gets the page's address, as it always got one.
  const { stripeFields, ...withoutFields } = inApp.body;
  const old = await p.start({ clientOrderId: inApp.clientOrderId, checkout: undefined });
  assert.deepEqual([old.status, old.body], [200, withoutFields]);

  const clientOrderId = randomUUID();
  const hosted = await p.start({ clientOrderId, checkout: "hosted" });
  assert.match(hosted.body.url, /^https:\/\/checkout\.stripe\.test\//);
  assert.equal("stripeFields" in hosted.body, false);
  const met = await p.start({ clientOrderId });
  assert.deepEqual([met.status, met.body], [200, { ...hosted.body, stripeFields: null }]);
  assert.equal(stripe.checkoutSessionsCreated(), 2);
});

test("taps at the same moment start one in-app Checkout", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const taps = await Promise.all([1, 2, 3].map(() => p.start({ clientOrderId })));
  for (const { body } of taps) assert.deepEqual(body, taps[0].body);
  assert.deepEqual(taps.map(({ status }) => status).sort(), [200, 200, 201]);
  assert.equal(madeAtStripe(), 1);
});

test("when Stripe fails, a repeat starts the kind of Checkout that was asked for first, also much later", async () => {
  const p = await place();
  for (const minutesLater of [0, 45]) {
    const clientOrderId = randomUUID();
    stripe.failNext("checkout.sessions.create");
    const failed = await p.start({ clientOrderId });
    assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
    await TableSession.updateOne(
      { restaurantId: p.restaurantId, "paymentInProgress.url": { $exists: false }, status: "paying" },
      [{ $set: { "paymentInProgress.expiresAt": { $subtract: ["$paymentInProgress.expiresAt", minutesLater * 60_000] } } }],
      { updatePipeline: true }
    );
    const again = await p.start({ clientOrderId, checkout: "hosted" });
    assert.deepEqual([again.status, again.body.url], [200, p.pageOf(again.body.pickupToken)]);
  }
});

test("without the publishable key the in-app Checkout is not configured and starts nothing, and the hosted one works", async () => {
  const p = await place();
  // The secret key pasted in its place must never reach a browser.
  for (const key of [undefined, "", "sk_test_in_app_checkout"]) {
    if (key === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = key;
    const clientOrderId = randomUUID();
    const refused = await p.start({ clientOrderId });
    assert.deepEqual([refused.status, refused.body.code], [503, "STRIPE_NOT_CONFIGURED"]);
    assert.equal(await TableSession.countDocuments({ restaurantId: p.restaurantId, status: "paying" }), 0);
    const hosted = await p.start({ clientOrderId, checkout: "hosted" });
    assert.equal(hosted.status, 201, JSON.stringify(hosted.body));
    assert.equal((await cancel(hosted.body.pickupToken)).status, 200);
  }
});

test("a Checkout of a kind that does not exist is refused by field", async () => {
  const p = await place();
  const refused = await p.start({ checkout: "embedded" });
  assert.deepEqual([refused.status, refused.body.code, Object.keys(refused.body.fields ?? refused.body.details?.fields ?? {})], [
    400, "VALIDATION", ["checkout"],
  ]);
});

const reads = async (pickupToken, expected) => {
  const { status, body } = await read(pickupToken);
  assert.deepEqual([status, body], [200, expected], JSON.stringify(body));
};

test("the page finds its running Checkout again by the Pickup's link, and reading changes nothing", async () => {
  const p = await place();
  const pickup = await begin(p);
  const { url, expiresAt, totalCents, stripeFields } = pickup.body;
  const before = await TableSession.findOne({ restaurantId: p.restaurantId }).lean();
  await reads(pickup.token, { state: "open", checkout: { url, expiresAt, totalCents, stripeFields } });
  await reads(pickup.token, { state: "open", checkout: { url, expiresAt, totalCents, stripeFields } });
  assert.equal((await read(pickup.token)).headers["cache-control"], "no-store");
  assert.deepEqual(await TableSession.findOne({ restaurantId: p.restaurantId }).lean(), before);
  assert.deepEqual([stripe.checkoutSessionsCreated(), callsTo("checkout.sessions.expire").length], [1, 0]);

  const hosted = (await p.start({ checkout: "hosted" })).body;
  await reads(hosted.pickupToken, {
    state: "open",
    checkout: { url: hosted.url, expiresAt: hosted.expiresAt, totalCents: 1450, stripeFields: null },
  });
  assert.equal((await read("f".repeat(32))).status, 404);
});

const isNotOpen = (state) => ({ state, checkout: null });

test("once the guest finished the Checkout the page reads that it is being confirmed, and paid only when it is recorded", async () => {
  const p = await place();
  const { token, checkoutId } = await begin(p);
  stripe.completeCheckoutSession(checkoutId);
  await reads(token, isNotOpen("confirming"));
  assert.deepEqual(p.staff.events(), []);

  await tell(p, checkoutId, "completed");
  const paid = await p.staff.event("bill.paid");
  assert.deepEqual([paid.method, paid.totalCents], ["ONLINE", 1450]);
  await p.staff.event("order.created");
  await reads(token, isNotOpen("paid"));
  assert.equal(await statusOf(token), "pending");
});

test("a repeat of a paid Pickup has nothing left to pay on", async () => {
  const p = await place();
  const { token, checkoutId, clientOrderId } = await begin(p);
  stripe.completeCheckoutSession(checkoutId);
  const again = await p.start({ clientOrderId });
  assert.deepEqual(again.body, { pickupToken: token, paid: true, url: null, expiresAt: null, totalCents: 1450, stripeFields: null });
});

test("a guest who cancels ends the in-app Checkout at Stripe, and the page reads that it is over", async () => {
  const p = await place();
  const { token, checkoutId } = await begin(p);
  const cancelled = await cancel(token);
  assert.deepEqual([cancelled.status, cancelled.body], [200, { paid: false, latePaymentRefund: null }]);
  const checkout = await stripe.checkout.sessions.retrieve(checkoutId, {}, { stripeAccount: p.stripeAccountId });
  assert.equal(checkout.status, "expired");
  await reads(token, isNotOpen("over"));
});

test("a guest who goes back just after paying on the page gets the order", async () => {
  const p = await place();
  const { token, checkoutId } = await begin(p);
  stripe.completeCheckoutSession(checkoutId);
  assert.deepEqual((await cancel(token)).body, { paid: true, latePaymentRefund: null });
  await p.staff.event("order.created");
});

test("when the time to pay runs out the page reads so, until the Pickup is abandoned", async () => {
  const p = await place();
  for (const end of [
    (checkoutId) => tell(p, checkoutId, "expired"),
    () => createOnlinePickupExpirySweep({ now: () => new Date(Date.now() + 32 * 60_000) }).runOnce(),
  ]) {
    const { token, checkoutId } = await begin(p);
    await stripe.checkout.sessions.expire(checkoutId, {}, { stripeAccount: p.stripeAccountId });
    await reads(token, isNotOpen("expired"));
    await end(checkoutId);
    await reads(token, isNotOpen("over"));
  }
  await settle();
  assert.deepEqual(p.staff.events(), []);
});

test("when Stripe cannot be asked, the page reads its Checkout as open until its time is over", async () => {
  const p = await place();
  const { token, body } = await begin(p);
  stripe.setDown(true);
  const open = await read(token);
  assert.deepEqual([open.status, open.body.state, open.body.checkout.stripeFields], [200, "open", body.stripeFields]);
  await TableSession.updateOne({ restaurantId: p.restaurantId, status: "paying" }, { $set: { "paymentInProgress.expiresAt": new Date() } });
  await reads(token, isNotOpen("expired"));
});

test("repeating the order after the time ran out never starts a second Pickup that could be paid twice", async () => {
  const p = await place();
  const runOut = async () => {
    const pickup = await begin(p);
    await TableSession.updateOne(
      { restaurantId: p.restaurantId, "pickup.token": pickup.token },
      { $set: { "paymentInProgress.expiresAt": new Date(Date.now() - 1000) } }
    );
    return { ...pickup, repeat: () => p.start({ clientOrderId: pickup.clientOrderId }) };
  };
  const answers = async ({ repeat }, status, code) => {
    const res = await repeat();
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(res.body));
    return res.body;
  };

  const paid = await runOut();
  stripe.completeCheckoutSession(paid.checkoutId);
  // Stripe cannot be asked, so nobody knows that it is paid.
  stripe.setDown(true);
  await reads(paid.token, isNotOpen("expired"));
  await answers(paid, 502, "PAYMENT_PROVIDER_ERROR");
  stripe.setDown(false);
  const found = await answers(paid, 200, undefined);
  assert.deepEqual([found.pickupToken, found.paid], [paid.token, true]);

  const processing = await runOut();
  stripe.processCheckoutSession(processing.checkoutId);
  await answers(processing, 409, "BILL_PAYING_ONLINE");

  const unpaid = await runOut();
  await answers(unpaid, 409, "SESSION_CLOSED");
  await reads(unpaid.token, isNotOpen("over"));
});

test("a Pickup that Stripe never made a Checkout for has none running, and reading it starts none", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  stripe.failNext("checkout.sessions.create");
  assert.equal((await p.start({ clientOrderId })).status, 502);
  const { pickup } = await TableSession.findOne({ restaurantId: p.restaurantId }).lean();
  await reads(pickup.token, isNotOpen("none"));
  assert.equal(stripe.checkoutSessionsCreated(), 1);
});

test("a delayed payment on the in-app Checkout is confirmed until it settles; one that fails ends the Pickup", async () => {
  const p = await place();
  const failing = await begin(p);
  stripe.processCheckoutSession(failing.checkoutId);
  await tell(p, failing.checkoutId, "completed");
  await reads(failing.token, isNotOpen("confirming"));
  assert.equal((await cancel(failing.token)).body.code, "BILL_PAYING_ONLINE");
  stripe.failDelayedPayment(failing.checkoutId);
  await tell(p, failing.checkoutId, "async_payment_failed");
  await reads(failing.token, isNotOpen("over"));

  const settling = await begin(p);
  stripe.processCheckoutSession(settling.checkoutId);
  await tell(p, settling.checkoutId, "completed");
  stripe.completeCheckoutSession(settling.checkoutId);
  await tell(p, settling.checkoutId, "async_payment_succeeded");
  await reads(settling.token, isNotOpen("paid"));
});

test("money that arrives on the in-app Checkout after the Pickup was abandoned is given back once", async () => {
  const p = await place();
  const { token, checkoutId } = await begin(p);
  await cancel(token);
  stripe.completeCheckoutSession(checkoutId);
  await tell(p, checkoutId, "completed");
  await tell(p, checkoutId, "completed");
  assert.equal(stripe.refundsCreated(), 1);
  assert.deepEqual((await p.refunds()).map(({ amountCents, reason }) => [amountCents, reason]), [[1450, "SESSION_CLOSED"]]);
  await reads(token, isNotOpen("over"));
});

test("without the publishable key an in-app Checkout that is running cannot be read, but a hosted one can", async () => {
  const p = await place();
  const { token } = await begin(p);
  const hosted = (await p.start({ checkout: "hosted" })).body;
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  const refused = await read(token);
  assert.deepEqual([refused.status, refused.body.code], [503, "STRIPE_NOT_CONFIGURED"]);
  assert.equal((await read(hosted.pickupToken)).body.state, "open");
});

test("the client secret is in no log line, no event and nothing staff read", async () => {
  const p = await place();
  const { token, checkoutId, clientOrderId, body } = await begin(p);
  const guestToken = (await request(app).post(`/api/v1/pickups/${token}/guest-token`)).body.token;
  const guest = await connectSocket(port, guestToken);
  // The paths that log something about a Checkout.
  stripe.setDown(true);
  await read(token);
  await p.start({ clientOrderId });
  assert.equal((await cancel(token)).status, 502);
  await statusOf(token);
  stripe.setDown(false);
  stripe.completeCheckoutSession(checkoutId);
  await statusOf(token);
  await p.staff.event("bill.paid");
  await guest.event("bill.paid");
  await settle();

  const logged = capturedLogs.map((entry) => (entry?.err ? { ...entry, err: { ...entry.err, message: entry.err.message, stack: entry.err.stack } } : entry));
  assert.ok(logged.length > 2);
  const status = (await request(app).get(`/api/v1/pickups/${token}`)).body;
  for (const seen of [logged, p.staff.messages, guest.messages, status]) {
    assert.equal(JSON.stringify(seen).includes(body.stripeFields.clientSecret.split("_secret_")[1]), false);
  }
});
