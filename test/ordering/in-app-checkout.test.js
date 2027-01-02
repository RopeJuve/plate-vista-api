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
  checkoutIdOf,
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
  assert.equal(stripe.checkoutSessionsCreated(), 1);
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
