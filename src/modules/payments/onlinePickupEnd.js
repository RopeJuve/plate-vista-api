import mongoose from "mongoose";
import TableSession, { PAYMENT_IN_PROGRESS_KIND, PICKUP_CHANNEL, SESSION_KIND } from "../ordering/session.model.js";
import { cancelHeldOrder } from "../ordering/pickup.service.js";
import { expireOnlinePaymentCheckout, hasOnlinePaymentFailed } from "../payouts/stripe.js";
import { isRefunded } from "./latePayment.service.js";
import { reconcileOnlinePayment } from "./onlinePayment.service.js";
import { stripeAccountOf } from "./stripeContext.js";
import { captureException, logger } from "../../shared/logger.js";

// How an online Pickup that waits for its payment ends without one
// (docs/payments-contract.md "Online Pickups"): the guest cancels, the
// checkout expires, or a delayed payment fails. It closes only once Stripe
// says that its checkout can no longer be paid, so no money can be on its way
// for an order that is gone; a payment that went through is recorded instead,
// which releases the order. Staff never knew of it, so nothing is published.

export const PICKUP_END = Object.freeze({
  PAID: "PAID",
  ABANDONED: "ABANDONED",
  // Stripe is still taking a delayed payment (a bank debit); nothing changed.
  PROCESSING: "PROCESSING",
});

const ONLINE_PICKUP = { kind: SESSION_KIND.PICKUP, "pickup.channel": PICKUP_CHANNEL.ONLINE };

const readPickup = ({ restaurantId }, sessionId) =>
  TableSession.findOne({ _id: sessionId, restaurantId, ...ONLINE_PICKUP })
    .select("status pickup.number paymentInProgress")
    .lean();

// Closes the session and cancels its held order, unless the bill has moved on
// from this attempt: it was paid, or got a new attempt or a Checkout Session.
// Returns whether it closed.
const close = async ({ restaurantId }, sessionId, { attemptId, checkoutSessionId }) => {
  const mongoSession = await mongoose.startSession();
  try {
    return await mongoSession.withTransaction(async () => {
      // Writes the session, so a payment being recorded at this moment
      // conflicts: one of the two runs again and sees the other. Never `open`
      // in between, which the index from before Pickups could refuse
      // (ordering/pickupReadiness.js).
      const closed = await TableSession.updateOne(
        {
          _id: sessionId,
          restaurantId,
          status: "paying",
          "paymentInProgress.attemptId": attemptId,
          "paymentInProgress.checkoutSessionId": checkoutSessionId ?? { $exists: false },
        },
        { $set: { status: "closed", closedAt: new Date() }, $unset: { paymentInProgress: 1 } }
      ).session(mongoSession);
      if (closed.matchedCount === 0) return false;
      await cancelHeldOrder({ restaurantId, sessionId, mongoSession });
      return true;
    });
  } finally {
    await mongoSession.endSession();
  }
};

// The bill can move on while Stripe is asked; then it is read again.
const END_ATTEMPTS = 4;

// Ends the online payment an online Pickup waits for. `onlyIf(attempt)` leaves
// an attempt alone that is not the one meant; `paymentFailed` says Stripe
// reported that its delayed payment failed; without that, the payment's own
// state is read, as that report may never arrive. Returns a PICKUP_END, or null when
// there is no such Pickup or `onlyIf` left it alone. Stripe failures throw and
// change nothing.
export const endOnlinePickup = async (ctx, sessionId, { onlyIf = () => true, paymentFailed = false } = {}) => {
  // The attempt Stripe said is complete but not paid.
  let processing = null;
  for (let turn = 0; turn < END_ATTEMPTS; turn += 1) {
    const session = await readPickup(ctx, sessionId);
    if (!session) return null;
    // A Pickup has its number exactly when it was paid.
    if (session.pickup.number != null) return PICKUP_END.PAID;
    const attempt = session.paymentInProgress;
    if (session.status !== "paying" || !attempt) return PICKUP_END.ABANDONED;
    if (!onlyIf(attempt)) return null;
    if (processing === attempt.attemptId) return PICKUP_END.PROCESSING;

    const { checkoutSessionId } = attempt;
    // Its payment was given back while it still waited: Stripe calls that
    // checkout paid for good, but there is nothing left to wait for.
    if (checkoutSessionId && (await isRefunded(ctx.restaurantId, checkoutSessionId))) {
      if (await close(ctx, sessionId, attempt)) return PICKUP_END.ABANDONED;
      continue;
    }
    // Without a Checkout Session on the bill nobody was ever sent to one.
    const checkout = { stripeAccountId: await stripeAccountOf(ctx.restaurantId), checkoutSessionId };
    const outcome = checkoutSessionId ? await expireOnlinePaymentCheckout(checkout) : "expired";
    if (outcome === "complete") {
      if (await reconcileOnlinePayment(ctx.restaurantId, sessionId)) continue;
      if (!paymentFailed && !(await hasOnlinePaymentFailed(checkout))) {
        processing = attempt.attemptId;
        continue;
      }
    }
    if (await close(ctx, sessionId, attempt)) return PICKUP_END.ABANDONED;
  }
  throw new Error(`online Pickup ${sessionId} kept changing while it was being ended`);
};

// Ends the online Pickups, across restaurants, whose checkout expired by
// `now`, whether or not their guest or Stripe's webhook ever comes back. Takes
// up to `limit` of them, from the one after `after` on. Returns how many it
// ended and `next`, the `after` for the next run: one that has to wait (its
// payment is processing, or Stripe fails) then never keeps others waiting.
export const expireOnlinePickups = async ({ now = new Date(), limit = 50, after = null } = {}) => {
  const due = await TableSession.find({
    ...ONLINE_PICKUP,
    status: "paying",
    "paymentInProgress.kind": PAYMENT_IN_PROGRESS_KIND.ONLINE,
    "paymentInProgress.expiresAt": { $lte: now },
    ...(after ? { _id: { $gt: after } } : {}),
  })
    .select("restaurantId")
    .sort({ _id: 1 })
    .limit(limit)
    .setOptions({ skipTenant: true })
    .lean();
  let ended = 0;
  for (const { _id, restaurantId } of due) {
    try {
      const end = await endOnlinePickup({ restaurantId, requestId: "online-pickup-expiry" }, _id, {
        onlyIf: ({ expiresAt }) => expiresAt <= now,
      });
      if (end === PICKUP_END.PAID || end === PICKUP_END.ABANDONED) ended += 1;
    } catch (error) {
      logger.error({ restaurantId: String(restaurantId), sessionId: String(_id), err: error }, "ending an expired online Pickup failed");
      captureException(error);
    }
  }
  return { ended, next: due.length === limit ? due[due.length - 1]._id : null };
};
