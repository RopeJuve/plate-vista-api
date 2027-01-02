import { stripePublishableKey } from "../payouts/stripe.js";
import { stripeAccountOf } from "./stripeContext.js";

// What a guest's browser needs for a Checkout that is running
// (docs/payments-contract.md "The Checkout").

// The contract's StripeFields of an online payment in progress, or null for a
// hosted Checkout. Throws STRIPE_NOT_CONFIGURED without a publishable key.
export const stripeFieldsOf = async (restaurantId, { clientSecret }) => {
  if (!clientSecret) return null;
  const publishableKey = stripePublishableKey();
  return { clientSecret, stripeAccountId: await stripeAccountOf(restaurantId), publishableKey };
};
