import { CHECKOUT_KIND, PAYMENT_IN_PROGRESS_KIND } from "../ordering/session.model.js";
import { retrieveOnlinePaymentCheckout, stripePublishableKey } from "../payouts/stripe.js";
import Payment from "./payment.model.js";
import { stripeAccountOf } from "./stripeContext.js";
import { logger } from "../../shared/logger.js";

// The Checkout a bill is being paid on (GLOSSARY.md), as the guest's app reads
// it (docs/payments-contract.md "The Checkout").

// The contract's StripeFields of an online payment in progress, or null for a
// hosted Checkout. Throws STRIPE_NOT_CONFIGURED without a publishable key.
export const stripeFieldsOf = async (restaurantId, { clientSecret }) => {
  if (!clientSecret) return null;
  const publishableKey = stripePublishableKey();
  return { clientSecret, stripeAccountId: await stripeAccountOf(restaurantId), publishableKey };
};

// Throws STRIPE_NOT_CONFIGURED when the server cannot serve this kind of
// Checkout: the in-app one could not show its fields without a publishable key.
export const assertCheckoutConfigured = (checkoutKind) => {
  if (checkoutKind === CHECKOUT_KIND.IN_APP) stripePublishableKey();
};

// What the answer to starting a payment adds for `checkoutKind`, the Checkout
// the guest's app asked for: the contract's stripeFields, only for the in-app
// one; null when there is nothing to pay on, or a hosted one runs.
export const stripeFieldsFor = async ({ restaurantId, checkoutKind }, attempt) =>
  checkoutKind === CHECKOUT_KIND.IN_APP
    ? { stripeFields: attempt ? await stripeFieldsOf(restaurantId, attempt) : null }
    : {};

const STRIPE_PATIENCE_MS = 5000;

// How the Checkout Session that `session` is frozen for stands at Stripe:
// "open", "complete" or "expired"; null when Stripe cannot be asked. Until it
// expires that can be read as open: a finished one takes no second payment, so
// sending the guest back there costs them nothing.
export const askHowCheckoutStands = async ({ restaurantId, requestId }, session) => {
  const { checkoutSessionId } = session.paymentInProgress;
  try {
    const stripeAccountId = await stripeAccountOf(restaurantId);
    const { status } = await retrieveOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId, timeoutMs: STRIPE_PATIENCE_MS });
    return status;
  } catch (error) {
    logger.warn(
      { restaurantId: String(restaurantId), sessionId: String(session._id), requestId, err: error },
      "Stripe could not be asked about a running Checkout"
    );
    return null;
  }
};

const without = (state) => ({ state, checkout: null });

// The contract's RunningCheckout of `session`, a table's or a Pickup's. Only
// reads: it never starts, renews, freezes or ends a payment.
export const readRunningCheckout = async (ctx, session) => {
  if (await Payment.exists({ restaurantId: ctx.restaurantId, sessionId: session._id })) return without("paid");
  if (session.status === "closed") return without("over");
  const attempt = session.paymentInProgress;
  if (session.status !== "paying" || attempt?.kind !== PAYMENT_IN_PROGRESS_KIND.ONLINE || !attempt.url) return without("none");

  const standing = await askHowCheckoutStands(ctx, session);
  if (standing === "complete") return without("confirming");
  if (standing === "expired" || attempt.expiresAt.getTime() <= Date.now()) return without("expired");
  return {
    state: "open",
    checkout: {
      url: attempt.url,
      expiresAt: attempt.expiresAt.toISOString(),
      totalCents: attempt.amountCents,
      stripeFields: await stripeFieldsOf(ctx.restaurantId, attempt),
    },
  };
};
