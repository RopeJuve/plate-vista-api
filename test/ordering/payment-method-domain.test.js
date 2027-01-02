process.env.JWT_SECRET = "test-secret-payment-method-domain";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoMemoryServer } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateToken, hashPassword } from "../../src/shared/auth.js";
import { capturedLogs, clearCapturedLogs } from "../../src/shared/logger.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import { createCheckoutDomainSweep } from "../../src/jobs/checkoutDomainSweep.js";
import { registerCheckoutDomainOnAllAccounts } from "../../src/modules/payouts/checkoutDomain.service.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { accountState, createFakeStripe } from "../support/fakeStripe.js";

const DOMAIN = "guest.example.com";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_ACCOUNT_WEBHOOK_SECRET: "whsec_test_domain_account_events",
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: `https://${DOMAIN}/`,
};
const READY = accountState({ cardPayments: "active", ownerDue: false });

let mongod;
let app;
let request;
let passwordHash;
let fake;

// A restaurant whose owner has started onboarding.
const place = async () => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}` });
  const owner = await Employee.create({
    restaurantId: restaurant._id,
    employee: `owner-${suffix}`,
    email: `owner-${suffix}@example.com`,
    password: passwordHash,
    position: "owner",
    role: "owner",
  });
  const asOwner = (method) =>
    request(app)[method]("/api/v1/restaurant/payout-account").set("Authorization", `Bearer ${generateToken(owner)}`);
  assert.equal((await asOwner("post")).status, 200);
  const { payoutAccount } = await Restaurant.findById(restaurant._id).lean();
  return { restaurant, asOwner, accountId: payoutAccount.stripeAccountId };
};

const deliverAccountEvent = (accountId) => {
  const { body, signature } = fake.signedEvent(
    {
      id: `evt_${randomUUID()}`,
      object: "v2.core.event",
      type: "v2.core.account[configuration.merchant].capability_status_updated",
      livemode: false,
      created: new Date().toISOString(),
      context: null,
      related_object: { id: accountId, type: "v2.core.account", url: `/v2/core/accounts/${accountId}` },
    },
    STRIPE_ENV.STRIPE_ACCOUNT_WEBHOOK_SECRET
  );
  return request(app)
    .post("/api/v1/webhooks/stripe/accounts")
    .set("Content-Type", "application/json")
    .set("Stripe-Signature", signature)
    .send(body);
};

const storedAccount = async (restaurant) => (await Restaurant.findById(restaurant._id).lean()).payoutAccount;
const domainsOf = (accountId) => fake.domainsOn(accountId).map((domain) => domain.domain_name);

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGO_DB_URL = mongod.getUri();
  await connectToDatabase();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  passwordHash = await hashPassword("supersecret1");
}, { timeout: 120000 });

test.beforeEach(async () => {
  Object.assign(process.env, STRIPE_ENV);
  await Restaurant.deleteMany({});
  clearCapturedLogs();
  fake = createFakeStripe();
  setStripeClient(fake);
});

test.afterEach(() => {
  for (const name of Object.keys(STRIPE_ENV)) delete process.env[name];
  setStripeClient(null);
});

test.after(async () => {
  await disconnectDatabase();
  await mongod?.stop();
});

test("the guest app's domain is registered on the Payout Account, not the platform's, once it can take charges", async () => {
  const { accountId } = await place();
  assert.equal((await deliverAccountEvent(accountId)).status, 200);
  assert.deepEqual(domainsOf(accountId), [], "not before it can take charges");

  fake.updateAccount(accountId, READY);
  assert.equal((await deliverAccountEvent(accountId)).status, 200);
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);
  assert.deepEqual(domainsOf("platform"), []);
});

test("the owner's return from onboarding registers it too, without waiting for an event", async () => {
  const { asOwner, accountId } = await place();
  fake.updateAccount(accountId, READY);
  const res = await asOwner("get");
  assert.equal(res.body.chargesEnabled, true);
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);
});

test("more events register nothing again, also when Stripe already has the domain", async () => {
  const { restaurant, accountId } = await place();
  fake.updateAccount(accountId, READY);
  for (let i = 0; i < 2; i += 1) assert.equal((await deliverAccountEvent(accountId)).status, 200);
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);

  // As if the reply to the registration had been lost.
  await Restaurant.updateOne({ _id: restaurant._id }, { $unset: { "payoutAccount.checkoutDomain": "" } });
  assert.equal((await deliverAccountEvent(accountId)).status, 200);
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);
});

test("two events at once register it once", async () => {
  const { accountId } = await place();
  fake.updateAccount(accountId, READY);
  const answers = await Promise.all([deliverAccountEvent(accountId), deliverAccountEvent(accountId)]);
  assert.deepEqual(answers.map((res) => res.status), [200, 200]);
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);
  assert.equal(fake.calls.filter(([op]) => op === "paymentMethodDomains.create").length, 1);
});

test("a failure is logged, leaves the webhook and online payments alone, and is tried again by the sweep", async () => {
  const { restaurant, accountId } = await place();
  fake.updateAccount(accountId, READY);
  fake.failNext("paymentMethodDomains.create");
  const failedAt = Date.now();
  assert.equal((await deliverAccountEvent(accountId)).status, 200);
  assert.equal((await storedAccount(restaurant)).chargesEnabled, true);
  assert.deepEqual(domainsOf(accountId), []);
  assert.ok(capturedLogs.some((entry) => entry?.stripeAccountId === accountId && entry.err));

  const sweepAt = (minutes) =>
    createCheckoutDomainSweep({ now: () => new Date(failedAt + minutes * 60_000) }).runOnce();
  assert.equal((await sweepAt(1)).tried, 0, "not at once");
  assert.equal((await sweepAt(20)).tried, 1);
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);
  assert.equal((await sweepAt(60)).tried, 0, "done");
});

test("a failure does not disturb the owner's return from onboarding", async () => {
  const { asOwner, accountId } = await place();
  fake.updateAccount(accountId, READY);
  fake.failNext("paymentMethodDomains.list");
  const res = await asOwner("get");
  assert.equal(res.status, 200);
  assert.equal(res.body.chargesEnabled, true);
});

test("when Apple Pay is not active on the new domain, it is validated; while that does not help, it counts as failed", async () => {
  const first = await place();
  fake.updateAccount(first.accountId, READY);
  fake.nextDomain({ apple_pay: "inactive" });
  const failedAt = Date.now();
  assert.equal((await deliverAccountEvent(first.accountId)).status, 200);
  const [domain] = fake.domainsOn(first.accountId);
  assert.equal(domain.apple_pay.status, "inactive");
  const failure = capturedLogs.find((entry) => entry?.stripeAccountId === first.accountId && entry.err);
  assert.match(failure.err.message, /apple_pay could not verify the domain/);

  fake.changeDomain(domain.id, { apple_pay: "active" });
  await createCheckoutDomainSweep({ now: () => new Date(failedAt + 20 * 60_000) }).runOnce();
  assert.equal(fake.domainsOn(first.accountId)[0].apple_pay.status, "active");
  assert.equal(fake.domainsOn(first.accountId).length, 1);
});

test("a domain switched off in the Stripe Dashboard stays off", async () => {
  const { restaurant, accountId } = await place();
  fake.updateAccount(accountId, READY);
  await deliverAccountEvent(accountId);
  fake.switchOffDomain(fake.domainsOn(accountId)[0].id);
  await Restaurant.updateOne({ _id: restaurant._id }, { $unset: { "payoutAccount.checkoutDomain": "" } });
  await deliverAccountEvent(accountId);
  assert.deepEqual(fake.domainsOn(accountId).map(({ enabled }) => enabled), [false]);
});

test("without a public https guest app address nothing is registered, and it is made up for once there is one", async () => {
  const { accountId } = await place();
  fake.updateAccount(accountId, READY);
  for (const url of [undefined, "http://127.0.0.1:4174"]) {
    if (url) process.env.GUEST_APP_URL = url;
    else delete process.env.GUEST_APP_URL;
    assert.equal((await deliverAccountEvent(accountId)).status, 200);
    assert.equal((await createCheckoutDomainSweep().runOnce()).tried, 0);
  }
  assert.equal(fake.calls.some(([op]) => op.startsWith("paymentMethodDomains.")), false);

  process.env.GUEST_APP_URL = `https://${DOMAIN}`;
  await createCheckoutDomainSweep().runOnce();
  assert.deepEqual(domainsOf(accountId), [DOMAIN]);
});

test("the sweep registers the new domain when the guest app moves", async () => {
  const { accountId } = await place();
  fake.updateAccount(accountId, READY);
  await deliverAccountEvent(accountId);
  process.env.GUEST_APP_URL = "https://new.example.com";
  await createCheckoutDomainSweep().runOnce();
  assert.deepEqual(domainsOf(accountId), [DOMAIN, "new.example.com"]);
});

test("the script registers the domain on every Payout Account, goes on after a failure, and can run again", async () => {
  const places = [await place(), await place(), await place()];
  await Restaurant.create({ name: "No account", slug: "no-account" });
  const [one, two, three] = places.map(({ accountId }) => accountId);
  fake.failNext("paymentMethodDomains.create");

  const first = await registerCheckoutDomainOnAllAccounts();
  assert.deepEqual(
    { ...first, failed: first.failed.map(({ stripeAccountId }) => stripeAccountId) },
    { domain: DOMAIN, accounts: 3, registered: 2, alreadyRegistered: 0, switchedOff: 0, busy: 0, failed: [one] }
  );
  assert.deepEqual([one, two, three].map(domainsOf), [[], [DOMAIN], [DOMAIN]]);

  // At once: an operator's run does not wait for the next try.
  const again = await registerCheckoutDomainOnAllAccounts();
  assert.deepEqual(again, {
    domain: DOMAIN, accounts: 3, registered: 1, alreadyRegistered: 2, switchedOff: 0, busy: 0, failed: [],
  });
  assert.deepEqual([one, two, three].map(domainsOf), [[DOMAIN], [DOMAIN], [DOMAIN]]);
  assert.deepEqual(domainsOf("platform"), []);
});

test("the script refuses to run without Stripe or a guest app address it can register", async () => {
  process.env.GUEST_APP_URL = "http://127.0.0.1:4174";
  await assert.rejects(registerCheckoutDomainOnAllAccounts(), /GUEST_APP_URL/);
  delete process.env.GUEST_APP_URL;
  await assert.rejects(registerCheckoutDomainOnAllAccounts(), { code: "STRIPE_NOT_CONFIGURED" });
});
