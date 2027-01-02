process.env.JWT_SECRET = "test-secret-in-app-checkout-table";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateToken } from "../../src/shared/auth.js";
import { capturedLogs, clearCapturedLogs } from "../../src/shared/logger.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import Payment from "../../src/modules/payments/payment.model.js";
import { signing } from "../../src/modules/payments/signing.js";
import Order from "../../src/modules/ordering/order.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFakeStripe } from "../support/fakeStripe.js";
import {
  checkoutIdOfSecret,
  connectSocket,
  LEGAL,
  sendStripeEvent,
  settle,
  startServer,
} from "../support/orderingServer.js";

// A table's Bill paid on our own Checkout in the guest app, with Stripe's
// fields in it (#172, ADR-0013). Everything goes over HTTP and the WebSocket,
// as guests, staff and Stripe see it.

const WEBHOOK_SECRET = "whsec_in_app_checkout_table_test";
const PUBLISHABLE_KEY = "pk_test_in_app_checkout_table";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_in_app_checkout_table",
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

// A table whose guest ordered a pizza for 14.50 €, with that guest's and a
// staff screen connected.
const seat = async () => {
  const suffix = randomUUID().slice(0, 8);
  const slug = `r-${suffix}`;
  const stripeAccountId = `acct_${suffix}`;
  const { _id: restaurantId } = await Restaurant.create({
    name: `R${suffix}`,
    slug,
    legal: LEGAL,
    tse: { setupStep: "DONE", tssSerial: "serial", clientId: "client" },
    payoutAccount: { stripeAccountId, chargesEnabled: true, detailsSubmitted: true },
  });
  const owner = generateToken(
    await Employee.create({
      restaurantId,
      employee: `owner-${suffix}`,
      email: `owner-${suffix}@example.com`,
      password: "x".repeat(60),
      position: "owner",
      role: "owner",
    })
  );
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", position: 1 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1450, categoryId: food._id, inStock: true });
  const table = await Table.create({ restaurantId, tableNumber: 1, capacity: 4 });
  const staff = await connectSocket(port, owner);

  const scan = async (joinCode) => {
    const { status, body } = await request(app).post(`/api/v1/auth/table/${table.qrCode}`).send({ joinCode });
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const { token: guestToken, sessionId, joinCode } = await scan();
  const guest = await connectSocket(port, guestToken);
  const order = () =>
    guest.ask("order.create", { clientOrderId: randomUUID(), items: [{ productId: String(pizza._id), quantity: 1 }] });
  const ordered = await order();
  assert.equal(ordered.ok, true, JSON.stringify(ordered));

  const at = `/api/v1/sessions/${sessionId}`;
  const as = (token) => ({
    post: (path, body) => request(app).post(`${at}${path}`).set("Authorization", `Bearer ${token}`).send(body),
    get: (path) => request(app).get(`${at}${path}`).set("Authorization", `Bearer ${token}`),
  });
  return {
    restaurantId,
    sessionId,
    stripeAccountId,
    guestToken,
    ownerToken: owner,
    guest,
    staff,
    order,
    // Someone else at the table, who was told its join code.
    sitDown: async () => (await scan(joinCode)).token,
    // A guest presses "Pay online", in an app with the in-app Checkout or in one that sends `body`.
    start: (token = guestToken) => as(token).post("/online-payment", { checkout: "in_app" }),
    startWith: (body, token = guestToken) => as(token).post("/online-payment", body),
    read: (token = guestToken) => as(token).get("/online-payment"),
    cancel: () => as(guestToken).post("/online-payment/cancel"),
    bill: async () => (await as(guestToken).get("/bill")).body,
    receiptToken: () => as(guestToken).get("/receipt-token"),
    pay: (method) =>
      as(owner).post("/payments", { method, clientPaymentId: randomUUID(), expectedTotalCents: 1450 }),
    close: (body) => as(owner).post("/close", body),
    board: async () => (await request(app).get("/api/v1/staff/board").set("Authorization", `Bearer ${owner}`)).body,
    refunds: async () =>
      (await request(app).get("/api/v1/restaurant/online-payment-refunds").set("Authorization", `Bearer ${owner}`)).body.items,
    page: `https://guest.example.com/r/${slug}/t/${table.qrCode}/checkout`,
  };
};

// Starts the in-app Checkout; returns its answer and Stripe's id of it.
const begin = async (t) => {
  const { status, body } = await t.start();
  assert.equal(status, 200, JSON.stringify(body));
  return { body, checkoutId: checkoutIdOfSecret(body.stripeFields.clientSecret) };
};

const atStripe = (t, checkoutId) => stripe.checkout.sessions.retrieve(checkoutId, {}, { stripeAccount: t.stripeAccountId });

// What Stripe says about a Checkout Session now, in the webhook `type`.
const tell = async (t, checkoutId, type) => {
  const delivered = await sendStripeEvent({
    agent: request(app),
    stripe,
    secret: WEBHOOK_SECRET,
    account: t.stripeAccountId,
    type: `checkout.session.${type}`,
    object: await atStripe(t, checkoutId),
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

test.beforeEach(() => {
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  signing.requestSigning = async () => {};
  clearCapturedLogs();
});

test.afterEach(() => {
  for (const name of Object.keys(STRIPE_ENV)) delete process.env[name];
  setStripeClient(null);
  signing.requestSigning = realRequestSigning;
});

test.after(() => live?.stop());

test("a guest starts the in-app Checkout for the Bill: it freezes, and the answer has the table's page and what Stripe's fields need", async () => {
  const t = await seat();
  const { status, body } = await t.start();
  assert.equal(status, 200, JSON.stringify(body));
  const { clientSecret, ...fields } = body.stripeFields;
  assert.match(clientSecret, /^cs_test_\w+_secret_\w+$/);
  assert.deepEqual(fields, { stripeAccountId: t.stripeAccountId, publishableKey: PUBLISHABLE_KEY });
  assert.deepEqual(Object.keys(body).sort(), ["expiresAt", "stripeFields", "url"]);
  assert.equal(body.url, t.page);

  const [[, params, options]] = callsTo("checkout.sessions.create");
  assert.deepEqual(
    [options.stripeAccount, params.ui_mode, params.return_url, params.payment_intent_data.application_fee_amount],
    [t.stripeAccountId, "elements", t.page, 15]
  );

  assert.deepEqual(await t.staff.event("bill.frozen"), {
    sessionId: t.sessionId,
    expiresAt: body.expiresAt,
    kind: "ONLINE",
    readerName: null,
    totalCents: 1450,
  });
  const bill = await t.bill();
  assert.deepEqual([bill.session.status, bill.canPayOnline], ["paying", false]);
  assert.equal((await t.order()).error.code, "BILL_FROZEN");
});

test("another guest at the table gets the Checkout that runs, whichever kind it is and whichever their app asks for", async () => {
  const t = await seat();
  const other = await t.sitDown();
  const inApp = (await begin(t)).body;
  const same = await t.start(other);
  assert.deepEqual([same.status, same.body], [200, inApp]);
  // An app that knows nothing of it gets an address where it can pay, as it always got one.
  const { stripeFields, ...withoutFields } = inApp;
  for (const body of [undefined, {}, { checkout: "hosted" }]) {
    const old = await t.startWith(body, other);
    assert.deepEqual([old.status, old.body], [200, withoutFields]);
  }
  assert.equal(stripe.checkoutSessionsCreated(), 1);
  assert.equal((await t.cancel()).status, 200);

  const hosted = await t.startWith(undefined, other);
  assert.match(hosted.body.url, /^https:\/\/checkout\.stripe\.test\//);
  const met = await t.start();
  assert.deepEqual([met.status, met.body], [200, { ...hosted.body, stripeFields: null }]);
  assert.equal(stripe.checkoutSessionsCreated(), 2);
});

test("guests who press pay at the same moment get one in-app Checkout", async () => {
  const t = await seat();
  const other = await t.sitDown();
  const taps = await Promise.all([t.start(), t.start(other), t.start()]);
  for (const { status, body } of taps) assert.deepEqual([status, body], [200, taps[0].body]);
  assert.equal(taps[0].body.url, t.page);
  assert.ok(taps[0].body.stripeFields);
  assert.equal(madeAtStripe(), 1);
});

test("a start without the choice, or for the hosted page, answers as before", async () => {
  for (const body of [undefined, {}, { checkout: "hosted" }]) {
    const t = await seat();
    const res = await t.startWith(body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ["expiresAt", "url"]);
    assert.match(res.body.url, /^https:\/\/checkout\.stripe\.test\//);
    const [, params] = callsTo("checkout.sessions.create").at(-1);
    const tablePage = t.page.replace(/\/checkout$/, "");
    assert.deepEqual(
      [params.ui_mode, params.return_url, params.success_url, params.cancel_url],
      [undefined, undefined, `${tablePage}?payment=return`, `${tablePage}?payment=cancelled`]
    );
  }
});

test("a Checkout of a kind that does not exist is refused by field, and the Bill stays open", async () => {
  const t = await seat();
  const refused = await t.startWith({ checkout: "embedded" });
  assert.deepEqual([refused.status, refused.body.code, Object.keys(refused.body.fields ?? refused.body.details?.fields ?? {})], [
    400, "VALIDATION", ["checkout"],
  ]);
  assert.equal((await t.bill()).session.status, "open");
});

test("without the publishable key the in-app Checkout is not configured and freezes nothing, and the hosted one works", async () => {
  const t = await seat();
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  const refused = await t.start();
  assert.deepEqual([refused.status, refused.body.code], [503, "STRIPE_NOT_CONFIGURED"]);
  assert.equal((await t.bill()).session.status, "open");
  await settle();
  assert.equal(t.staff.events().includes("bill.frozen"), false);
  assert.equal((await t.startWith(undefined)).status, 200);
});

test("when Stripe cannot make the in-app Checkout the Bill opens again", async () => {
  const t = await seat();
  stripe.failNext("checkout.sessions.create");
  const failed = await t.start();
  assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
  assert.equal((await t.bill()).session.status, "open");
  assert.equal((await t.start()).status, 200);
});

const reads = async (t, expected, token) => {
  const { status, body } = await t.read(token);
  assert.deepEqual([status, body], [200, expected], JSON.stringify(body));
};
const isNotOpen = (state) => ({ state, checkout: null });
const sessionOf = (t) => TableSession.findOne({ _id: t.sessionId, restaurantId: t.restaurantId }).lean();

test("anyone at the table reads the running Checkout without starting one, and reading changes nothing", async () => {
  const t = await seat();
  const other = await t.sitDown();
  const { url, expiresAt, stripeFields } = (await begin(t)).body;
  const before = await sessionOf(t);
  const open = { state: "open", checkout: { url, expiresAt, totalCents: 1450, stripeFields } };
  for (const token of [other, t.guestToken]) await reads(t, open, token);
  assert.equal((await t.read()).headers["cache-control"], "no-store");
  assert.deepEqual(await sessionOf(t), before);
  assert.deepEqual([stripe.checkoutSessionsCreated(), callsTo("checkout.sessions.expire").length], [1, 0]);
});

test("a hosted Checkout is read with its url and without fields", async () => {
  const t = await seat();
  const { url, expiresAt } = (await t.startWith(undefined)).body;
  await reads(t, { state: "open", checkout: { url, expiresAt, totalCents: 1450, stripeFields: null } });
});

test("staff cannot read what a guest's Checkout is paid with", async () => {
  const t = await seat();
  await begin(t);
  const refused = await t.read(t.ownerToken);
  assert.equal(refused.status, 403);
  assert.equal(JSON.stringify(refused.body).includes("_secret_"), false);
});

test("a guest of another session, and someone without a token, cannot read the Checkout", async () => {
  const t = await seat();
  const stranger = await seat();
  await begin(t);
  assert.equal((await t.read(stranger.guestToken)).status, 404);
  assert.equal((await t.start(stranger.guestToken)).status, 404);
  assert.equal((await t.read("nobody")).status, 401);
});

test("reading the Checkout of a Bill that is not frozen answers that there is none, and freezes nothing", async () => {
  const t = await seat();
  await reads(t, isNotOpen("none"));
  const bill = await t.bill();
  assert.deepEqual([bill.session.status, bill.canPayOnline], ["open", true]);
  assert.equal((await t.order()).ok, true);
  assert.deepEqual(stripe.calls, []);
});

test("without the publishable key an in-app Checkout that is running cannot be read", async () => {
  const t = await seat();
  await begin(t);
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  const refused = await t.read();
  assert.deepEqual([refused.status, refused.body.code], [503, "STRIPE_NOT_CONFIGURED"]);
});

test("a guest who finished the in-app Checkout reads that it is being confirmed, and paid only when it is recorded", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  stripe.completeCheckoutSession(checkoutId);
  await reads(t, isNotOpen("confirming"));
  assert.equal(t.guest.events().includes("bill.paid"), false);

  await tell(t, checkoutId, "completed");
  const paid = await t.guest.event("bill.paid");
  assert.deepEqual([paid.method, paid.totalCents], ["ONLINE", 1450]);
  await reads(t, isNotOpen("paid"));
  assert.equal((await t.receiptToken()).status, 200);
  assert.equal((await t.close()).status, 200);
  await reads(t, isNotOpen("paid"));
});

const assertStopped = async (t, checkoutId, reason) => {
  assert.equal((await atStripe(t, checkoutId)).status, "expired");
  assert.deepEqual(await t.guest.event("bill.unfrozen"), { sessionId: t.sessionId, reason });
};

test("going back from the in-app Checkout ends it at Stripe, and the table can order and pay again", async () => {
  const t = await seat();
  const { checkoutId, body } = await begin(t);
  const cancelled = await t.cancel();
  assert.deepEqual([cancelled.status, cancelled.body], [200, { status: "open" }]);
  await assertStopped(t, checkoutId, "CANCELLED");
  await reads(t, isNotOpen("none"));
  assert.equal((await t.order()).ok, true);
  const again = await begin(t);
  assert.notEqual(again.body.stripeFields.clientSecret, body.stripeFields.clientSecret);
  assert.equal((await t.read()).body.checkout.totalCents, 2900);
});

test("going back just after paying on the page records the payment", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  stripe.completeCheckoutSession(checkoutId);
  assert.equal((await t.cancel()).status, 200);
  assert.equal((await t.guest.event("bill.paid")).method, "ONLINE");
  await reads(t, isNotOpen("paid"));
});

test("when Stripe cannot end the in-app Checkout the Bill stays frozen for it, and it can still be read", async () => {
  const t = await seat();
  const { body } = await begin(t);
  stripe.setDown(true);
  const failed = await t.cancel();
  assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
  const open = await t.read();
  assert.deepEqual([open.body.state, open.body.checkout.stripeFields], ["open", body.stripeFields]);
});

test("staff who take cash or a card win over the in-app Checkout", async () => {
  for (const method of ["CASH", "CARD_TERMINAL"]) {
    const t = await seat();
    const { checkoutId } = await begin(t);
    assert.equal((await t.pay(method)).status, 201);
    await assertStopped(t, checkoutId, "STAFF_PAYMENT");
    assert.equal((await t.guest.event("bill.paid")).method, method);
    await reads(t, isNotOpen("paid"));
  }
});

test("staff who take cash just after the guest paid on the page find the Bill paid", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  stripe.completeCheckoutSession(checkoutId);
  const refused = await t.pay("CASH");
  assert.deepEqual([refused.status, refused.body.code], [409, "BILL_PAID"]);
  assert.equal((await t.guest.event("bill.paid")).method, "ONLINE");
});

test("closing the table unpaid ends the in-app Checkout, and the page reads that it is over", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  assert.equal((await t.close({ unpaidReason: "walked out" })).status, 200);
  await assertStopped(t, checkoutId, "STAFF_PAYMENT");
  await reads(t, isNotOpen("over"));
});

test("when the time to pay runs out the page reads so, until the Bill opens again", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  await stripe.checkout.sessions.expire(checkoutId, {}, { stripeAccount: t.stripeAccountId });
  await reads(t, isNotOpen("expired"));
  await tell(t, checkoutId, "expired");
  await assertStopped(t, checkoutId, "EXPIRED");
  await reads(t, isNotOpen("none"));
  assert.equal((await t.order()).ok, true);
});

// The time to pay is over by the server's clock, and no webhook said so.
const runOut = (t) =>
  TableSession.updateOne(
    { _id: t.sessionId, restaurantId: t.restaurantId },
    { $set: { "paymentInProgress.expiresAt": new Date(Date.now() - 1000) } }
  );

test("a guest who pays after the time ran out gets a new Checkout, though Stripe's webhook never came", async () => {
  const t = await seat();
  const first = await begin(t);
  await runOut(t);
  await reads(t, isNotOpen("expired"));
  const again = await begin(t);
  assert.notEqual(again.checkoutId, first.checkoutId);
  await assertStopped(t, first.checkoutId, "EXPIRED");
  assert.equal((await t.read()).body.checkout.expiresAt, again.body.expiresAt);
  // The webhook comes after all: it is about the payment that is over.
  await tell(t, first.checkoutId, "expired");
  assert.equal((await t.read()).body.state, "open");
});

test("guests who pay at the same moment after the time ran out get one new Checkout", async () => {
  const t = await seat();
  const other = await t.sitDown();
  await begin(t);
  await runOut(t);
  const taps = await Promise.all([t.start(), t.start(other), t.start()]);
  for (const { status, body } of taps) assert.deepEqual([status, body], [200, taps[0].body], JSON.stringify(body));
  assert.equal(madeAtStripe(), 2);
  assert.equal((await t.read()).body.state, "open");
});

test("a guest who pays after the time ran out never pays a second time for a payment that Stripe has", async () => {
  const paid = await seat();
  stripe.completeCheckoutSession((await begin(paid)).checkoutId);
  await runOut(paid);
  const refused = await paid.start();
  assert.deepEqual([refused.status, refused.body.code], [409, "ONLINE_PAYMENT_UNAVAILABLE"]);
  assert.equal((await paid.guest.event("bill.paid")).method, "ONLINE");

  const processing = await seat();
  stripe.processCheckoutSession((await begin(processing)).checkoutId);
  await runOut(processing);
  const waiting = await processing.start();
  assert.deepEqual([waiting.status, waiting.body.code], [409, "BILL_PAYING_ONLINE"]);

  const unknown = await seat();
  await begin(unknown);
  await runOut(unknown);
  stripe.setDown(true);
  const failed = await unknown.start();
  assert.deepEqual([failed.status, failed.body.code], [502, "PAYMENT_PROVIDER_ERROR"]);
  stripe.setDown(false);
  for (const t of [processing, unknown]) assert.equal((await t.bill()).session.status, "paying");
  assert.equal(stripe.checkoutSessionsCreated(), 3);
});

test("an app without the in-app Checkout still waits for Stripe's webhook after the time ran out", async () => {
  const t = await seat();
  await t.startWith(undefined);
  await runOut(t);
  const refused = await t.startWith(undefined);
  assert.deepEqual([refused.status, refused.body.code], [409, "ONLINE_PAYMENT_UNAVAILABLE"]);
});

test("a delayed payment on the in-app Checkout is confirmed until it fails, and then the Bill opens", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  stripe.processCheckoutSession(checkoutId);
  await tell(t, checkoutId, "completed");
  await reads(t, isNotOpen("confirming"));
  assert.equal((await t.cancel()).body.code, "BILL_PAYING_ONLINE");
  stripe.failDelayedPayment(checkoutId);
  await tell(t, checkoutId, "async_payment_failed");
  assert.equal((await t.guest.event("bill.unfrozen")).reason, "FAILED");
  await reads(t, isNotOpen("none"));
});

test("money that arrives on the in-app Checkout after staff took cash is a Late Payment, given back once", async () => {
  const t = await seat();
  const { checkoutId } = await begin(t);
  stripe.setDown(true);
  assert.equal((await t.pay("CASH")).status, 201);
  stripe.setDown(false);
  stripe.completeCheckoutSession(checkoutId);
  await tell(t, checkoutId, "completed");
  await tell(t, checkoutId, "completed");
  assert.equal(stripe.refundsCreated(), 1);
  assert.deepEqual((await t.refunds()).map(({ amountCents, reason }) => [amountCents, reason]), [[1450, "BILL_ALREADY_PAID"]]);
  await reads(t, isNotOpen("paid"));
});

test("the client secret is in no event, no log line, and nothing else that guests or staff read", async () => {
  const t = await seat();
  const { checkoutId, body } = await begin(t);
  // Who joins a frozen Bill, and the paths that log something about a Checkout.
  const late = await connectSocket(port, t.guestToken);
  stripe.setDown(true);
  await t.read();
  assert.equal((await t.cancel()).status, 502);
  stripe.setDown(false);
  const seen = [await t.bill(), await t.board()];
  assert.equal((await t.cancel()).status, 200);
  await t.guest.event("bill.unfrozen");
  const again = await begin(t);
  stripe.completeCheckoutSession(again.checkoutId);
  await tell(t, again.checkoutId, "completed");
  for (const socket of [t.guest, t.staff, late]) await socket.event("bill.paid");
  await settle();

  const logged = capturedLogs.map((entry) => (entry?.err ? { ...entry, err: { ...entry.err, message: entry.err.message, stack: entry.err.stack } } : entry));
  assert.ok(logged.length > 1);
  assert.notEqual(again.checkoutId, checkoutId);
  const all = JSON.stringify([...seen, logged, t.guest.messages, t.staff.messages, late.messages]);
  for (const { stripeFields } of [body, again.body]) {
    assert.equal(all.includes(stripeFields.clientSecret.split("_secret_")[1]), false);
  }
});
