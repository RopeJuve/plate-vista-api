import mongoose from "mongoose";
import Payment, { PAYMENT_METHOD } from "./payment.model.js";
import Refund, { REFUND_STATUS } from "./refund.model.js";
import { publishRefundUpdated } from "./events.js";
import { announceRefund, completeRefund } from "./refundEffect.js";
import { failureOf, pendingReasonOf, refusalOf } from "./refundFailure.js";
import { stripeAccountOf } from "./stripeContext.js";
import { findStripeRefunds, retrieveOnlinePaymentCheckout, sendRefund } from "../payouts/stripe.js";
import { captureException, logger } from "../../shared/logger.js";

// Has Stripe send a `pending` Refund's money back, and keeps the Refund in step
// with what Stripe says about it (ADR-0012). The request, a retry, the sweep
// and the webhook can all be at it at once and in any order. What keeps the
// money from going back twice:
//   - one attempt has one idempotency key, and only a retry of a `failed`
//     Refund starts another attempt (refund.service.js);
//   - before asking for it, we look for this Refund at Stripe;
//   - only a clear no from Stripe makes it `failed`. No answer leaves it `pending`;
//   - what we learnt is saved only while that attempt is still the current one.

// One request or sweep at a time asks Stripe about a Refund. The lease is
// longer than that can take (REFUND_TIMEOUT in payouts/stripe.js), and nobody
// sends money with less than SENDING_MS of it left.
const LEASE_MS = 2 * 60_000;
const SENDING_MS = 50_000;

const FIRST_CHECK_MS = 60_000;
const LONGEST_CHECK_MS = 6 * 60 * 60_000;
const nextCheckAfter = (checks) => new Date(Date.now() + Math.min(FIRST_CHECK_MS * 2 ** Math.min(checks, 20), LONGEST_CHECK_MS));

// When the sweep takes over a Refund whose request never came back from Stripe.
export const firstCheckAt = () => nextCheckAfter(0);

const unleased = (now) => ({ $or: [{ "stripe.lockedUntil": null }, { "stripe.lockedUntil": { $lt: now } }] });

const claim = (refundId, now) =>
  Refund.findOneAndUpdate(
    { _id: refundId, status: REFUND_STATUS.PENDING, stripe: { $exists: true }, ...unleased(now) },
    { $set: { "stripe.lockedUntil": new Date(now.getTime() + LEASE_MS) } },
    { new: true }
  )
    .setOptions({ skipTenant: true })
    .lean();

const logOf = (refund) => ({
  restaurantId: String(refund.restaurantId),
  sessionId: String(refund.sessionId),
  refundId: String(refund._id),
  attempt: refund.stripe.attempt,
});

// The PaymentIntent the guest paid with. On an online Payment it is kept best
// effort only; its Checkout Session always knows it.
const paymentIntentOf = async (refund, stripeAccountId) => {
  const payment = await Payment.findOne({ _id: refund.paymentId, restaurantId: refund.restaurantId })
    .select("method clientPaymentId card.paymentIntentId")
    .lean();
  if (payment.method === PAYMENT_METHOD.CARD_READER) return payment.clientPaymentId;
  if (payment.card?.paymentIntentId) return payment.card.paymentIntentId;
  const checkout = await retrieveOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId: payment.clientPaymentId });
  if (!checkout.payment_intent) throw new Error(`Checkout Session ${payment.clientPaymentId} has no PaymentIntent`);
  return checkout.payment_intent;
};

// What Stripe's refunds for this Refund mean for it: { status, stripeRefundId,
// pendingReason | failure }. Null when none was made for its current attempt
// and none of an earlier one is still alive.
const outcomeOf = (refund, stripeRefunds) => {
  const alive = stripeRefunds.filter(({ status }) => status !== "failed" && status !== "canceled");
  if (alive.length > 1) {
    const error = new Error("Stripe has more than one refund for one Refund");
    logger.error({ ...logOf(refund), stripeRefundIds: alive.map(({ id }) => id) }, error.message);
    captureException(error);
  }
  const accepted = alive.find(({ status }) => status === "succeeded");
  if (accepted) return { status: REFUND_STATUS.DONE, stripeRefundId: accepted.id };
  if (alive.length > 0) {
    return { status: REFUND_STATUS.PENDING, stripeRefundId: alive[0].id, pendingReason: pendingReasonOf(alive[0]) };
  }
  const failed = stripeRefunds.find(({ attempt }) => attempt === refund.stripe.attempt);
  if (failed) return { status: REFUND_STATUS.FAILED, stripeRefundId: failed.id, failure: failureOf(failed) };
  return null;
};

const askStripe = async (refund) => {
  const stripeAccountId = await stripeAccountOf(refund.restaurantId);
  const paymentIntentId = await paymentIntentOf(refund, stripeAccountId);
  const found = async () => outcomeOf(refund, await findStripeRefunds({ stripeAccountId, paymentIntentId, refundId: refund._id }));

  const known = await found();
  if (known) return known;
  if (refund.stripe.lockedUntil.getTime() - Date.now() < SENDING_MS) throw new Error("too late to send this refund; it is tried again");
  const sent = await sendRefund({
    stripeAccountId,
    paymentIntentId,
    restaurantId: refund.restaurantId,
    refundId: refund._id,
    attempt: refund.stripe.attempt,
    amountCents: refund.amountCents,
  });
  if (sent.refund) return outcomeOf(refund, [sent.refund]);
  logger.warn({ ...logOf(refund), refused: sent.refused }, "Stripe refused a refund");
  return (await found()) ?? { status: REFUND_STATUS.FAILED, refused: true, failure: refusalOf(sent.refused) };
};

const saveDone = async (refund, { stripeRefundId }) => {
  const ctx = { restaurantId: refund.restaurantId };
  const mongoSession = await mongoose.startSession();
  let result;
  try {
    result = await mongoSession.withTransaction(() =>
      completeRefund(ctx, refund._id, mongoSession, { attempt: refund.stripe.attempt, stripeRefundId })
    );
  } finally {
    await mongoSession.endSession();
  }
  if (result) await announceRefund(ctx, result);
};

// Stripe can fail a refund it had accepted, so a `done` one too. It then stays
// in effect. A refusal never does that: it was about making the refund.
const saveFailed = async (refund, { stripeRefundId, refused, failure }) => {
  const failed = await Refund.findOneAndUpdate(
    {
      _id: refund._id,
      restaurantId: refund.restaurantId,
      "stripe.attempt": refund.stripe.attempt,
      status: refused ? REFUND_STATUS.PENDING : { $in: [REFUND_STATUS.PENDING, REFUND_STATUS.DONE] },
    },
    {
      $set: {
        status: REFUND_STATUS.FAILED,
        failure: { ...failure, at: new Date() },
        ...(stripeRefundId ? { "stripe.refundId": stripeRefundId } : {}),
      },
      $unset: { pendingReason: 1, "stripe.lockedUntil": 1, "stripe.nextCheckAt": 1 },
    },
    { new: true }
  );
  if (!failed) return;
  logger.warn({ ...logOf(failed), reason: failure.reason, tookEffect: Boolean(failed.tse) }, "a refund failed at Stripe");
  publishRefundUpdated(failed);
};

// Gives the lease back and has the sweep look again later.
const savePending = async (refund, { stripeRefundId, pendingReason }) => {
  const before = await Refund.findOneAndUpdate(
    {
      _id: refund._id,
      restaurantId: refund.restaurantId,
      "stripe.attempt": refund.stripe.attempt,
      "stripe.lockedUntil": refund.stripe.lockedUntil,
      status: REFUND_STATUS.PENDING,
    },
    {
      $set: {
        pendingReason,
        "stripe.nextCheckAt": nextCheckAfter(refund.stripe.checks),
        ...(stripeRefundId ? { "stripe.refundId": stripeRefundId } : {}),
      },
      $inc: { "stripe.checks": 1 },
      $unset: { "stripe.lockedUntil": 1 },
    }
  ).lean();
  if (before && before.pendingReason !== pendingReason) publishRefundUpdated({ ...before, pendingReason });
};

const save = (refund, outcome) => {
  if (outcome.status === REFUND_STATUS.DONE) return saveDone(refund, outcome);
  if (outcome.status === REFUND_STATUS.FAILED) return saveFailed(refund, outcome);
  return savePending(refund, outcome);
};

// Asks Stripe about a `pending` Refund, sends its money back when that was not
// done yet, and saves the result. Never throws: whatever goes wrong leaves it
// `pending` for the sweep. Does nothing while someone else is at it.
export const settleRefund = async (refundId, { now = new Date() } = {}) => {
  const refund = await claim(refundId, now);
  if (!refund) return;
  let outcome;
  try {
    outcome = await askStripe(refund);
  } catch (error) {
    logger.error({ ...logOf(refund), err: error }, "Stripe did not confirm a refund; it stays pending");
    captureException(error);
    outcome = { status: REFUND_STATUS.PENDING, pendingReason: "UNCONFIRMED" };
  }
  try {
    await save(refund, outcome);
  } catch (error) {
    // The lease runs out, and the sweep finds the refund at Stripe.
    logger.error({ ...logOf(refund), outcome: outcome.status, err: error }, "saving what Stripe said about a refund failed");
    captureException(error);
  }
};

// The sweep: `pending` Refunds left by a crash or a lost answer, and those
// Stripe is still working on, whose turn it is. Across restaurants.
export const settleDueRefunds = async ({ now = new Date(), limit = 20 } = {}) => {
  const due = await Refund.find({
    status: REFUND_STATUS.PENDING,
    "stripe.nextCheckAt": { $lte: now },
    ...unleased(now),
  })
    .sort({ "stripe.nextCheckAt": 1 })
    .limit(limit)
    .select("_id")
    .setOptions({ skipTenant: true })
    .lean();
  for (const { _id } of due) await settleRefund(_id, { now });
  return due.length;
};

// Stripe's `refund.updated` and `refund.failed`. They come in any order and more
// than once, so what counts is what Stripe says now. Refunds that are not a
// Refund's (a Late Payment's, one from the owner's own Stripe Dashboard) name
// none and are ignored. A Stripe failure throws, so that Stripe sends it again.
export const followStripeRefund = async (event) => {
  const stripeRefund = event.data?.object;
  const { restaurantId, refundId } = stripeRefund?.metadata || {};
  if (!mongoose.isValidObjectId(restaurantId) || !mongoose.isValidObjectId(refundId)) return;
  const log = { eventId: event.id, stripeRefundId: stripeRefund.id, account: event.account, restaurantId, refundId };
  const refund = await Refund.findOne({ _id: refundId, restaurantId }).lean();
  if (!refund?.stripe) {
    logger.warn(log, "Stripe refund names a Refund we don't have; ignored");
    return;
  }
  // Any connected account can name someone else's Refund.
  const stripeAccountId = await stripeAccountOf(restaurantId);
  if (!event.account || stripeAccountId !== event.account) {
    logger.warn(log, "Stripe refund event from another account than the Refund's Payout Account; ignored");
    return;
  }
  const paymentIntentId = await paymentIntentOf(refund, stripeAccountId);
  if (stripeRefund.payment_intent !== paymentIntentId) {
    logger.warn(log, "Stripe refund of another payment than the Refund's; ignored");
    return;
  }
  const stripeRefunds = await findStripeRefunds({ stripeAccountId, paymentIntentId, refundId });
  if (!stripeRefunds.some(({ id }) => id === stripeRefund.id)) {
    throw new Error(`Stripe does not list refund ${stripeRefund.id} yet`);
  }
  const outcome = outcomeOf(refund, stripeRefunds);
  // Still pending: the sweep keeps asking.
  if (outcome && outcome.status !== REFUND_STATUS.PENDING) await save(refund, outcome);
};
