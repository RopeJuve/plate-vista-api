// An online Pickup (GLOSSARY.md, ADR-0011): a guest without a token orders and
// is sent to Stripe. The order is held and hidden from staff until Stripe's
// webhook records the Payment, which releases it (pickup.service.js).
import mongoose from "mongoose";
import Restaurant from "../restaurants/restaurant.model.js";
import { openingStatusOf } from "../restaurants/openingGuard.js";
import Order from "./order.model.js";
import TableSession, { CHECKOUT_KIND, PICKUP_CHANNEL } from "./session.model.js";
import { openPickup, saveHeldOrder } from "./pickup.service.js";
import { canTakePickups, pickupUnavailable } from "./pickupReadiness.js";
import { findByToken } from "./pickupStatus.service.js";
import { priceItems } from "./pricing.js";
import { clientOrderIdTaken, startOnlinePickupSchema } from "./order.schemas.js";
import { canTakeOnlinePayments } from "../payouts/payout.service.js";
import Payment from "../payments/payment.model.js";
import {
  askStripeForCheckout,
  keepCheckout,
  newOnlineAttempt,
  stripeStillTakes,
} from "../payments/onlinePayment.service.js";
import { endOnlinePickup, PICKUP_END } from "../payments/onlinePickupEnd.js";
import { latePaymentRefundOf } from "../payments/latePayment.service.js";
import { stripeFieldsOf } from "../payments/runningCheckout.js";
import { stripeAccountOf } from "../payments/stripeContext.js";
import { retrieveOnlinePaymentCheckout, stripePublishableKey } from "../payouts/stripe.js";
import { AppError, duplicateKeyOn } from "../../shared/errors.js";
import { newLinkToken } from "../../shared/linkToken.js";
import { countPickupCheckout } from "../../shared/rateLimiters.js";
import { captureException, logger } from "../../shared/logger.js";
import { parseOrThrow } from "../../shared/validate.js";

const findActive = async (slug) => {
  const restaurant = await Restaurant.findOne({ slug: String(slug).toLowerCase(), status: "active" })
    .select("pickupEnabled onlinePickupPaused settings.timezone profile.openingHours")
    .lean();
  if (!restaurant) throw new AppError("NOT_FOUND", "Not found", 404);
  return restaurant;
};

// Prices the items, opens the session and saves its held Order, with the bill
// frozen from the start, all or nothing. Returns the session.
const hold = async (ctx, { clientOrderId, guestName, items }) => {
  const mongoSession = await mongoose.startSession();
  let counted;
  try {
    return await mongoSession.withTransaction(async () => {
      const priced = await priceItems(ctx.restaurantId, items, mongoSession, { missingIsOutOfStock: true });
      if (priced.totalCents === 0) throw new AppError("BILL_EMPTY", "There is nothing to pay for");
      const session = await openPickup({
        restaurantId: ctx.restaurantId,
        channel: PICKUP_CHANNEL.ONLINE,
        guestName,
        token: newLinkToken(),
        attempt: newOnlineAttempt(priced.totalCents, { checkoutKind: ctx.checkoutKind }),
        mongoSession,
      });
      await saveHeldOrder({ restaurantId: ctx.restaurantId, sessionId: session._id, clientOrderId, priced, mongoSession });
      // Last, so that a refused order or a clientOrderId already in use does not
      // count, and once, also when the transaction runs again.
      await (counted ??= countPickupCheckout(ctx));
      return session.toObject();
    });
  } finally {
    await mongoSession.endSession();
  }
};

const REFUSALS = {
  PICKUP_DISABLED: "This restaurant does not take pickup orders",
  PICKUP_UNAVAILABLE: pickupUnavailable().message,
  ONLINE_PAYMENT_UNAVAILABLE: "This restaurant cannot take online payments right now",
  ONLINE_PICKUP_PAUSED: "This restaurant has paused online pickups for now",
  RESTAURANT_CLOSED: "This restaurant is closed right now",
};
const refusal = (reason, details) => new AppError(reason, REFUSALS[reason], undefined, details);
const unavailable = () => refusal("ONLINE_PAYMENT_UNAVAILABLE");
const over = () => new AppError("SESSION_CLOSED", "This pickup was not paid in time; start a new one");

// The contract's stripeFields, only for a guest whose app asked for the in-app
// Checkout; null when there is nothing to pay on, or it is a hosted one.
const fieldsFor = async (ctx, attempt) =>
  ctx.checkoutKind === CHECKOUT_KIND.IN_APP
    ? { stripeFields: attempt ? await stripeFieldsOf(ctx.restaurantId, attempt) : null }
    : {};

const presentPaid = async (ctx, session, payment) => ({
  pickupToken: session.pickup.token,
  paid: true,
  url: null,
  expiresAt: null,
  totalCents: payment.amountCents,
  ...(await fieldsFor(ctx, null)),
});

const present = async (ctx, session, attempt) => ({
  pickupToken: session.pickup.token,
  paid: false,
  url: attempt.url,
  expiresAt: attempt.expiresAt.toISOString(),
  totalCents: attempt.amountCents,
  ...(await fieldsFor(ctx, attempt)),
});

// The online Pickup this clientOrderId started before, or null. The id is
// refused, and nothing is told about its order, when that is of another kind.
const findStarted = async ({ restaurantId }, clientOrderId) => {
  const order = await Order.findOne({ restaurantId, clientOrderId }).select("sessionId").lean();
  if (!order) return null;
  const session = await TableSession.findOne({ _id: order.sessionId, restaurantId }).lean();
  if (session?.pickup?.channel !== PICKUP_CHANNEL.ONLINE) {
    throw clientOrderIdTaken();
  }
  return session;
};

// Freezes the bill for a new attempt in place of one that never got as far as
// a Checkout Session. Returns the session, or null when it has moved on.
const renewAttempt = ({ restaurantId }, session) => {
  const { attemptId, amountCents, checkoutKind } = session.paymentInProgress;
  return TableSession.findOneAndUpdate(
    {
      _id: session._id,
      restaurantId,
      status: "paying",
      "paymentInProgress.attemptId": attemptId,
      "paymentInProgress.url": { $exists: false },
    },
    { $set: { paymentInProgress: newOnlineAttempt(amountCents, { checkoutKind }) } },
    { new: true }
  ).lean();
};

// Gives the Pickup its Checkout Session, also when an earlier request froze
// the bill and never finished (it crashed, or Stripe failed). Nobody is sent
// to a Checkout Session before it is kept on the bill, so the one that is kept
// is the only one that can be paid. Returns null when the bill has moved on.
const openCheckout = async (ctx, session) => {
  const frozen = stripeStillTakes(session.paymentInProgress) ? session : await renewAttempt(ctx, session);
  if (!frozen) return null;
  const attempt = frozen.paymentInProgress;
  const checkout = await askStripeForCheckout(ctx, frozen, attempt);
  if (!(await keepCheckout(ctx, frozen._id, attempt, checkout))) return null;
  return present(ctx, frozen, { ...attempt, ...checkout });
};

const findPayment = ({ restaurantId }, session) =>
  Payment.findOne({ restaurantId, sessionId: session._id }).select("amountCents").lean();

const stillProcessing = () => new AppError("BILL_PAYING_ONLINE", "The payment for this pickup is still being processed");

// Ends the wait for the payment: Stripe is asked first, so afterwards the
// Pickup is either paid (true) or abandoned (false).
const endWait = async (ctx, session) => {
  let end;
  try {
    end = await endOnlinePickup(ctx, session._id);
  } catch (error) {
    logger.error(
      { restaurantId: String(ctx.restaurantId), sessionId: String(session._id), requestId: ctx.requestId, err: error },
      "ending an online Pickup failed"
    );
    captureException(error);
    throw new AppError("PAYMENT_PROVIDER_ERROR", "The payment provider could not be asked about this pickup");
  }
  if (end === PICKUP_END.PROCESSING) {
    throw stillProcessing();
  }
  return end === PICKUP_END.PAID;
};

const STRIPE_PATIENCE_MS = 5000;

// Whether the guest can still pay on the checkout they were sent to. When
// Stripe cannot be asked the answer is yes: a finished checkout takes no second
// payment, so sending the guest back there costs them nothing.
const isStillPayable = async (ctx, session) => {
  const { checkoutSessionId } = session.paymentInProgress;
  try {
    const stripeAccountId = await stripeAccountOf(ctx.restaurantId);
    const { status } = await retrieveOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId, timeoutMs: STRIPE_PATIENCE_MS });
    return status === "open";
  } catch (error) {
    logger.warn(
      { restaurantId: String(ctx.restaurantId), sessionId: String(session._id), requestId: ctx.requestId, err: error },
      "a repeated online Pickup could not be checked with Stripe; the guest gets the same checkout"
    );
    return true;
  }
};

// Where a Pickup started earlier stands: paid, on its way to Stripe, or over.
const resume = async (ctx, session) => {
  const payment = await findPayment(ctx, session);
  if (payment) return presentPaid(ctx, session, payment);
  const attempt = session.paymentInProgress;
  if (session.status !== "paying" || !attempt) throw over();
  if (!attempt.url) {
    if (!(await canTakePickups())) throw pickupUnavailable();
    if (!(await canTakeOnlinePayments(ctx.restaurantId))) throw unavailable();
    return openCheckout(ctx, session);
  }
  const expired = attempt.expiresAt.getTime() <= Date.now();
  if (!expired && (await isStillPayable(ctx, session))) return present(ctx, session, attempt);
  // The guest has finished it, with the webhook still to come, or it expired.
  let paid;
  try {
    paid = await endWait(ctx, session);
  } catch (error) {
    // Stripe just said that the guest finished it: until it is known how that
    // ended, they must not start another.
    if (!expired && error?.code === "PAYMENT_PROVIDER_ERROR") throw stillProcessing();
    throw error;
  }
  if (!paid) throw over();
  return presentPaid(ctx, session, await findPayment(ctx, session));
};

const RESUME_ATTEMPTS = 3;

// A repeat at the same moment can move the bill on; then it is read again.
const resumeStarted = async (ctx, clientOrderId) => {
  for (let attempt = 0; attempt < RESUME_ATTEMPTS; attempt += 1) {
    const checkout = await resume(ctx, await findStarted(ctx, clientOrderId));
    if (checkout) return checkout;
  }
  throw new AppError("PAYMENT_PROVIDER_ERROR", "The payment provider could not start the online payment");
};

// Why a guest cannot start an online Pickup at this restaurant now, as the
// error code that starting one answers and its details; null when they can.
const whyUnavailable = async (restaurant) => {
  if (!restaurant.pickupEnabled) return { reason: "PICKUP_DISABLED" };
  if (!(await canTakePickups())) return { reason: "PICKUP_UNAVAILABLE" };
  if (!process.env.GUEST_APP_URL || !(await canTakeOnlinePayments(restaurant._id))) {
    return { reason: "ONLINE_PAYMENT_UNAVAILABLE" };
  }
  if (restaurant.onlinePickupPaused) return { reason: "ONLINE_PICKUP_PAUSED" };
  const { open, nextOpensAt } = openingStatusOf(restaurant);
  return open ? null : { reason: "RESTAURANT_CLOSED", details: { nextOpensAt } };
};

// The contract's PickupAvailability, for before the guest fills a cart.
export const getPickupAvailability = async (slug) => {
  const refused = await whyUnavailable(await findActive(slug));
  return { available: !refused, reason: refused?.reason ?? null, nextOpensAt: refused?.details?.nextOpensAt ?? null };
};

// Starts an online Pickup and has Stripe make its Checkout Session. The same
// clientOrderId again finds the same Pickup, whatever became of the first
// request. Returns { checkout, replayed }: the contract's PickupCheckout.
export const startOnlinePickup = async (slug, input, { requestId, clientIp } = {}) => {
  const payload = parseOrThrow(startOnlinePickupSchema, input ?? {});
  const restaurant = await findActive(slug);
  const ctx = { restaurantId: restaurant._id, requestId, clientIp, checkoutKind: payload.checkout };
  const replay = async () => ({ checkout: await resumeStarted(ctx, payload.clientOrderId), replayed: true });

  if (await findStarted(ctx, payload.clientOrderId)) return replay();
  const refused = await whyUnavailable(restaurant);
  if (refused) throw refusal(refused.reason, refused.details);
  // Before anything is frozen for a page that could not show its fields.
  if (ctx.checkoutKind === CHECKOUT_KIND.IN_APP) stripePublishableKey();
  let session;
  try {
    session = await hold(ctx, payload);
  } catch (error) {
    // The same clientOrderId twice at once: the other request was first.
    if (duplicateKeyOn(error) !== "clientOrderId") throw error;
    return replay();
  }
  const checkout = await openCheckout(ctx, session);
  return checkout ? { checkout, replayed: false } : replay();
};

// The guest gives up an online Pickup, proving it is theirs with its token.
// Returns the contract's PickupCancellation.
export const cancelOnlinePickup = async (pickupToken, { requestId } = {}) => {
  const session = await findByToken(pickupToken);
  const { restaurantId } = session;
  const paid = await endWait({ restaurantId, requestId }, session);
  return { paid, latePaymentRefund: await latePaymentRefundOf(restaurantId, session._id) };
};
