// An online Pickup (GLOSSARY.md, ADR-0011): a guest without a token orders and
// is sent to Stripe. The order is held and hidden from staff until Stripe's
// webhook records the Payment, which releases it (pickup.service.js).
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import Restaurant from "../restaurants/restaurant.model.js";
import Order from "./order.model.js";
import TableSession, { PICKUP_CHANNEL } from "./session.model.js";
import { openPickup, saveHeldOrder } from "./pickup.service.js";
import { priceItems } from "./pricing.js";
import { startOnlinePickupSchema } from "./order.schemas.js";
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
import { AppError, duplicateKeyOn } from "../../shared/errors.js";
import { captureException, logger } from "../../shared/logger.js";
import { parseOrThrow } from "../../shared/validate.js";

// 128 random bits, as for a receipt token.
const newPickupToken = () => randomBytes(16).toString("hex");
const PICKUP_TOKEN = /^[0-9a-f]{32}$/;

const findActive = async (slug) => {
  const restaurant = await Restaurant.findOne({ slug: String(slug).toLowerCase(), status: "active" }).select("pickupEnabled").lean();
  if (!restaurant) throw new AppError("NOT_FOUND", "Not found", 404);
  return restaurant;
};

// Prices the items, opens the session and saves its held Order, with the bill
// frozen from the start, all or nothing. Returns the session.
const hold = async (ctx, { clientOrderId, guestName, items }) => {
  const mongoSession = await mongoose.startSession();
  try {
    return await mongoSession.withTransaction(async () => {
      const priced = await priceItems(ctx.restaurantId, items, mongoSession, { missingIsOutOfStock: true });
      if (priced.totalCents === 0) throw new AppError("BILL_EMPTY", "There is nothing to pay for");
      const session = await openPickup({
        restaurantId: ctx.restaurantId,
        channel: PICKUP_CHANNEL.ONLINE,
        guestName,
        token: newPickupToken(),
        attempt: newOnlineAttempt(priced.totalCents),
        mongoSession,
      });
      await saveHeldOrder({ restaurantId: ctx.restaurantId, sessionId: session._id, clientOrderId, priced, mongoSession });
      return session.toObject();
    });
  } finally {
    await mongoSession.endSession();
  }
};

const REFUSALS = {
  PICKUP_DISABLED: "This restaurant does not take pickup orders",
  ONLINE_PAYMENT_UNAVAILABLE: "This restaurant cannot take online payments right now",
};
const refusal = (reason) => new AppError(reason, REFUSALS[reason]);
const unavailable = () => refusal("ONLINE_PAYMENT_UNAVAILABLE");
const over = () => new AppError("SESSION_CLOSED", "This pickup was not paid in time; start a new one");

const presentPaid = (session, payment) => ({
  pickupToken: session.pickup.token,
  paid: true,
  url: null,
  expiresAt: null,
  totalCents: payment.amountCents,
});

const present = (session, attempt) => ({
  pickupToken: session.pickup.token,
  paid: false,
  url: attempt.url,
  expiresAt: attempt.expiresAt.toISOString(),
  totalCents: attempt.amountCents,
});

// The online Pickup this clientOrderId started before, or null. The id is
// refused, and nothing is told about its order, when that is of another kind.
const findStarted = async ({ restaurantId }, clientOrderId) => {
  const order = await Order.findOne({ restaurantId, clientOrderId }).select("sessionId").lean();
  if (!order) return null;
  const session = await TableSession.findOne({ _id: order.sessionId, restaurantId }).lean();
  if (session?.pickup?.channel !== PICKUP_CHANNEL.ONLINE) {
    const message = "clientOrderId was used for another order";
    throw new AppError("VALIDATION", message, 400, { fields: { clientOrderId: message } });
  }
  return session;
};

// Freezes the bill for a new attempt in place of one that never got as far as
// a Checkout Session. Returns the session, or null when it has moved on.
const renewAttempt = ({ restaurantId }, session) =>
  TableSession.findOneAndUpdate(
    {
      _id: session._id,
      restaurantId,
      status: "paying",
      "paymentInProgress.attemptId": session.paymentInProgress.attemptId,
      "paymentInProgress.url": { $exists: false },
    },
    { $set: { paymentInProgress: newOnlineAttempt(session.paymentInProgress.amountCents) } },
    { new: true }
  ).lean();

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
  return present(frozen, { ...attempt, url: checkout.url });
};

const findPayment = ({ restaurantId }, session) =>
  Payment.findOne({ restaurantId, sessionId: session._id }).select("amountCents").lean();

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
    throw new AppError("BILL_PAYING_ONLINE", "The payment for this pickup is still being processed");
  }
  return end === PICKUP_END.PAID;
};

// Where a Pickup started earlier stands: paid, on its way to Stripe, or over.
const resume = async (ctx, session) => {
  const payment = await findPayment(ctx, session);
  if (payment) return presentPaid(session, payment);
  const attempt = session.paymentInProgress;
  if (session.status !== "paying" || !attempt) throw over();
  if (!attempt.url) {
    if (!(await canTakeOnlinePayments(ctx.restaurantId))) throw unavailable();
    return openCheckout(ctx, session);
  }
  if (attempt.expiresAt.getTime() > Date.now()) return present(session, attempt);
  // Expired: it can only have been paid already, with the webhook still to come.
  if (!(await endWait(ctx, session))) throw over();
  return presentPaid(session, await findPayment(ctx, session));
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
// error code that starting one answers; null when they can.
const whyUnavailable = async (restaurant) => {
  if (!restaurant.pickupEnabled) return "PICKUP_DISABLED";
  if (!process.env.GUEST_APP_URL || !(await canTakeOnlinePayments(restaurant._id))) return "ONLINE_PAYMENT_UNAVAILABLE";
  return null;
};

// The contract's PickupAvailability, for before the guest fills a cart.
export const getPickupAvailability = async (slug) => {
  const reason = await whyUnavailable(await findActive(slug));
  return { available: !reason, reason };
};

// Starts an online Pickup and has Stripe make its Checkout Session. The same
// clientOrderId again finds the same Pickup, whatever became of the first
// request. Returns { checkout, replayed }: the contract's PickupCheckout.
export const startOnlinePickup = async (slug, input, { requestId } = {}) => {
  const payload = parseOrThrow(startOnlinePickupSchema, input ?? {});
  const restaurant = await findActive(slug);
  const ctx = { restaurantId: restaurant._id, requestId };
  const replay = async () => ({ checkout: await resumeStarted(ctx, payload.clientOrderId), replayed: true });

  if (await findStarted(ctx, payload.clientOrderId)) return replay();
  const reason = await whyUnavailable(restaurant);
  if (reason) throw refusal(reason);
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
// Also when the restaurant is no longer active, so a checkout never stays open
// that the guest wants gone. Returns the contract's PickupCancellation.
export const cancelOnlinePickup = async (slug, pickupToken, { requestId } = {}) => {
  const restaurant = await Restaurant.findOne({ slug: String(slug).toLowerCase() }).select("_id").lean();
  const session =
    restaurant && PICKUP_TOKEN.test(pickupToken)
      ? await TableSession.findOne({ restaurantId: restaurant._id, "pickup.token": pickupToken }).select("_id").lean()
      : null;
  if (!session) throw new AppError("NOT_FOUND", "Not found", 404);
  const paid = await endWait({ restaurantId: restaurant._id, requestId }, session);
  return { paid, latePaymentRefund: await latePaymentRefundOf(restaurant._id, session._id) };
};
