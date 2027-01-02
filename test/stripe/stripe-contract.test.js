// Contract test: runs Plate Vista's own Stripe calls (src/modules/payouts/stripe.js)
// against Stripe test mode, so a call Stripe's API version refuses fails here,
// not at the till. test/support/fakeStripe.js only knows what we told it.
//
// Runs only with a test-mode STRIPE_SECRET_KEY and STRIPE_TEST_ACCOUNT_ID (a
// connected test account that can take card payments); skips otherwise.
// `npm run test:stripe` reads them from .env.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import {
  captureCardReaderPayment,
  cancelCardReaderPaymentIntent,
  collectOnCardReader,
  createCardReaderPaymentIntent,
  createOnlinePaymentCheckout,
  createTerminalLocation,
  expireOnlinePaymentCheckout,
  findStripeRefunds,
  hasOnlinePaymentFailed,
  isStripeTestMode,
  listCardReaders,
  presentTestCard,
  registerCardReader,
  removeCardReader,
  refundOnlinePayment,
  registerPaymentMethodDomain,
  retrieveCardReaderPaymentDetails,
  retrieveCardReaderPaymentIntent,
  retrieveOnlinePaymentCheckout,
  retrievePayoutAccount,
  sendRefund,
  stopCollectingOnCardReader,
} from "../../src/modules/payouts/stripe.js";

const stripeAccountId = process.env.STRIPE_TEST_ACCOUNT_ID;
const skip =
  !isStripeTestMode() || !stripeAccountId
    ? "needs a test-mode STRIPE_SECRET_KEY and STRIPE_TEST_ACCOUNT_ID"
    : false;

// Stripe settles a Simulated Reader's card a moment after the test helper.
const waitForStatus = async (paymentIntentId, wanted) => {
  let intent;
  for (let i = 0; i < 20; i += 1) {
    intent = await retrieveCardReaderPaymentIntent({ stripeAccountId, paymentIntentId });
    if (wanted.includes(intent.status)) return intent;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(`PaymentIntent ${paymentIntentId} stayed ${intent.status}, wanted ${wanted.join(" or ")}`);
};

describe("Stripe contract (test mode)", { skip }, () => {
  // Cleanup only; the calls under test go through src/modules/payouts/stripe.js.
  const sdk = skip ? null : new Stripe(process.env.STRIPE_SECRET_KEY);
  const run = randomUUID();
  let locationId;
  let stripeReaderId;

  before(async () => {
    locationId = await createTerminalLocation({
      stripeAccountId,
      restaurantId: `contract-${run}`,
      displayName: `Contract test ${run.slice(0, 8)}`,
      address: { street: "Teststraße 1", zip: "10115", city: "Berlin", country: "DE" },
    });
    ({ stripeReaderId } = await registerCardReader({
      stripeAccountId,
      locationId,
      label: "Contract test",
      simulated: true,
    }));
  });

  after(async () => {
    if (stripeReaderId) await removeCardReader({ stripeAccountId, stripeReaderId });
    if (locationId) await sdk.terminal.locations.del(locationId, {}, { stripeAccount: stripeAccountId });
  });

  test("the Payout Account can be read", async () => {
    const account = await retrievePayoutAccount(stripeAccountId);
    assert.ok(account, "retrievePayoutAccount returned nothing");
  });

  test("a registered Simulated Reader is listed under its Location", async () => {
    const readers = await listCardReaders({ stripeAccountId, locationId });
    assert.ok(readers.some((reader) => reader.stripeReaderId === stripeReaderId));
  });

  test("an approved card on the reader authorizes, gives card-present details, and captures", async () => {
    const attemptId = randomUUID();
    const { paymentIntentId } = await createCardReaderPaymentIntent({
      stripeAccountId,
      attemptId,
      amountCents: 1450,
      applicationFeeCents: 1,
      metadata: { contractTest: run },
    });
    await collectOnCardReader({ stripeAccountId, stripeReaderId, paymentIntentId, attemptId });
    await presentTestCard({ stripeAccountId, stripeReaderId, card: "APPROVED" });

    const authorized = await waitForStatus(paymentIntentId, ["requires_capture"]);
    assert.equal(authorized.amountCents, 1450);
    const details = await retrieveCardReaderPaymentDetails({ stripeAccountId, paymentIntentId });
    assert.equal(details?.type, "card_present");
    assert.equal(details.last4, "4242");

    await captureCardReaderPayment({ stripeAccountId, paymentIntentId });
    await waitForStatus(paymentIntentId, ["succeeded"]);
  });

  // A card reader payment of 14.50 €, captured.
  const paid = async (applicationFeeCents) => {
    const attemptId = randomUUID();
    const { paymentIntentId } = await createCardReaderPaymentIntent({
      stripeAccountId,
      attemptId,
      amountCents: 1450,
      applicationFeeCents,
      metadata: { contractTest: run },
    });
    await collectOnCardReader({ stripeAccountId, stripeReaderId, paymentIntentId, attemptId });
    await presentTestCard({ stripeAccountId, stripeReaderId, card: "APPROVED" });
    await waitForStatus(paymentIntentId, ["requires_capture"]);
    await captureCardReaderPayment({ stripeAccountId, paymentIntentId });
    await waitForStatus(paymentIntentId, ["succeeded"]);
    return { stripeAccountId, paymentIntentId, restaurantId: `contract-${run}` };
  };

  test("a payment is refunded in parts with its platform fee, each part once, and never more than was paid", async () => {
    const payment = await paid(20);
    const first = { ...payment, refundId: `first-${run}`, attempt: 1, amountCents: 1000 };
    assert.deepEqual(await findStripeRefunds(first), []);
    const { refund } = await sendRefund(first);
    assert.deepEqual([refund.status, refund.attempt], ["succeeded", 1]);
    assert.equal((await sendRefund(first)).refund.id, refund.id);

    const second = { ...payment, refundId: `second-${run}`, attempt: 1, amountCents: 1000 };
    const { refused } = await sendRefund(second);
    assert.ok(refused?.message, "more than is left is refused");
    assert.deepEqual(await findStripeRefunds(second), []);
    assert.equal((await sendRefund({ ...second, attempt: 2, amountCents: 450 })).refund.status, "succeeded");
    assert.deepEqual((await findStripeRefunds(first)).map(({ id, status }) => [id, status]), [[refund.id, "succeeded"]]);

    const { refused: usedUp } = await sendRefund({ ...payment, refundId: `third-${run}`, attempt: 1, amountCents: 1 });
    assert.equal(usedUp?.code, "charge_already_refunded");
  });

  test("a payment without a platform fee is refunded", async () => {
    const payment = await paid(0);
    const { refund } = await sendRefund({ ...payment, refundId: `no-fee-${run}`, attempt: 1, amountCents: 1450 });
    assert.equal(refund?.status, "succeeded");
  });

  test("a Late Payment is refunded in full once, with and without a platform fee", async () => {
    for (const fee of [20, 0]) {
      const late = { ...(await paid(fee)), checkoutSessionId: `late-${fee}-${run}` };
      const { refundId } = await refundOnlinePayment(late);
      assert.ok(refundId);
      assert.equal((await refundOnlinePayment(late)).refundId, refundId);
    }
  });

  test("a declined card leaves the PaymentIntent with Stripe's reason, and it can be stopped and cancelled", async () => {
    const attemptId = randomUUID();
    const { paymentIntentId } = await createCardReaderPaymentIntent({
      stripeAccountId,
      attemptId,
      amountCents: 900,
      applicationFeeCents: 0,
      metadata: { contractTest: run },
    });
    await collectOnCardReader({ stripeAccountId, stripeReaderId, paymentIntentId, attemptId });
    await presentTestCard({ stripeAccountId, stripeReaderId, card: "DECLINED" });

    const declined = await waitForStatus(paymentIntentId, ["requires_payment_method"]);
    assert.ok(declined.lastPaymentError, "a decline carries last_payment_error");

    await stopCollectingOnCardReader({ stripeAccountId, stripeReaderId, paymentIntentId });
    await cancelCardReaderPaymentIntent({ stripeAccountId, paymentIntentId });
    await waitForStatus(paymentIntentId, ["canceled"]);
  });

  test("a reader collecting can be stopped, and its PaymentIntent cancelled twice", async () => {
    const attemptId = randomUUID();
    const { paymentIntentId } = await createCardReaderPaymentIntent({
      stripeAccountId,
      attemptId,
      amountCents: 500,
      applicationFeeCents: 0,
      metadata: { contractTest: run },
    });
    await collectOnCardReader({ stripeAccountId, stripeReaderId, paymentIntentId, attemptId });
    await stopCollectingOnCardReader({ stripeAccountId, stripeReaderId, paymentIntentId });
    await cancelCardReaderPaymentIntent({ stripeAccountId, paymentIntentId });
    await cancelCardReaderPaymentIntent({ stripeAccountId, paymentIntentId });
    await waitForStatus(paymentIntentId, ["canceled"]);
  });

  // Stripe can't delete a domain, so this is not a new one on every run but one
  // per API version: its first run registers it, later ones find it.
  test("a payment method domain is registered once, on the Payout Account only, and can be validated", async () => {
    const domain = `v${sdk.getConstant("DEFAULT_API_VERSION").replaceAll(".", "-")}.example.com`;
    const onPayoutAccount = { stripeAccount: stripeAccountId };
    const first = await registerPaymentMethodDomain({ stripeAccountId, domain });
    assert.ok(["registered", "alreadyRegistered"].includes(first.outcome), first.outcome);
    assert.equal((await registerPaymentMethodDomain({ stripeAccountId, domain })).outcome, "alreadyRegistered");

    const { data } = await sdk.paymentMethodDomains.list({ domain_name: domain }, onPayoutAccount);
    assert.equal(data.length, 1);
    assert.equal((await sdk.paymentMethodDomains.list({ domain_name: domain })).data.length, 0);
    // registerPaymentMethodDomain validates only an inactive domain.
    const validated = await sdk.paymentMethodDomains.validate(data[0].id, {}, onPayoutAccount);
    assert.equal(validated.apple_pay.status, "active");
  });

  test("an online payment Checkout Session is made, read back and expired", async () => {
    const { checkoutSessionId, url } = await createOnlinePaymentCheckout({
      stripeAccountId,
      attemptId: randomUUID(),
      lines: [
        { quantity: 2, unitPriceCents: 450, title: "Espresso" },
        { quantity: 1, unitPriceCents: 550, title: "Kuchen" },
      ],
      amountCents: 1450,
      applicationFeeCents: 1,
      expiresAt: new Date(Date.now() + 31 * 60 * 1000),
      successUrl: "https://example.com/paid",
      cancelUrl: "https://example.com/back",
      metadata: { contractTest: run },
    });
    assert.ok(url);
    const checkout = await retrieveOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId });
    assert.equal(checkout.amount_total, 1450);
    assert.equal(await hasOnlinePaymentFailed({ stripeAccountId, checkoutSessionId }), false);
    assert.equal(await expireOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId }), "expired");
  });

  test("an in-app Checkout Session is made in elements mode, once per attempt, read back and expired", async () => {
    const request = {
      stripeAccountId,
      attemptId: randomUUID(),
      lines: [{ quantity: 2, unitPriceCents: 450, title: "Espresso" }],
      amountCents: 900,
      applicationFeeCents: 1,
      expiresAt: new Date(Date.now() + 31 * 60 * 1000),
      returnUrl: "https://example.com/checkout",
      metadata: { contractTest: run },
    };
    const made = await createOnlinePaymentCheckout(request);
    const { checkoutSessionId } = made;
    assert.equal(made.url, null);
    assert.ok(made.clientSecret.startsWith(checkoutSessionId));
    assert.deepEqual(await createOnlinePaymentCheckout(request), made);

    const checkout = await retrieveOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId });
    assert.deepEqual(
      [checkout.status, checkout.ui_mode, checkout.return_url, checkout.amount_total, checkout.currency],
      ["open", "elements", request.returnUrl, 900, "eur"]
    );
    assert.equal(await expireOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId }), "expired");
  });
});
