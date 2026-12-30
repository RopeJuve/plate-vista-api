import Refund, { REFUND_STATUS } from "./refund.model.js";
import { publishBillRefunded, publishRefundUpdated } from "./events.js";
import { isPaymentUnsigned } from "./refundSignature.js";
import { askToSign } from "./signing.js";
import { announceRefundedPickup, refundPaidPickup } from "../ordering/refundedOrder.js";
import { captureException, logger } from "../../shared/logger.js";

// What a Refund does once the money is on its way back (ADR-0012).

// Makes a `pending` Refund `done` in the caller's transaction. The first time,
// it takes effect: its items come off the order and it waits for its
// signature. One that took effect before, whose money came back and was sent
// again, only changes its status. `attempt` is the attempt at Stripe that
// worked. Returns { refund, pickup } for announceRefund (`pickup` null when it
// had taken effect), or null when it was not pending for that attempt any more.
export const completeRefund = async (ctx, refundId, mongoSession, { attempt, stripeRefundId } = {}) => {
  const { restaurantId } = ctx;
  const pending = {
    _id: refundId,
    restaurantId,
    status: REFUND_STATUS.PENDING,
    ...(attempt === undefined ? {} : { "stripe.attempt": attempt }),
  };
  const before = await Refund.findOne(pending).select("restaurantId paymentId tse.status").session(mongoSession).lean();
  if (!before) return null;
  const first = !before.tse;
  const waitsForPayment = first && (await isPaymentUnsigned(before, mongoSession));
  const refund = await Refund.findOneAndUpdate(
    pending,
    {
      $set: {
        status: REFUND_STATUS.DONE,
        ...(first
          ? { refundedAt: new Date(), tse: { status: "PENDING", retryCount: 0, ...(waitsForPayment ? { waitsForPayment } : {}) } }
          : {}),
        ...(stripeRefundId ? { "stripe.refundId": stripeRefundId } : {}),
      },
      $unset: { pendingReason: 1, failure: 1, "stripe.lockedUntil": 1, "stripe.nextCheckAt": 1 },
    },
    { new: true, session: mongoSession }
  );
  if (!refund) return null;
  if (!first) return { refund, pickup: null };
  const pickup = await refundPaidPickup({
    restaurantId,
    sessionId: refund.sessionId,
    lines: refund.lines,
    amountCents: refund.amountCents,
    actor: { id: refund.refundedBy },
    mongoSession,
  });
  return { refund, pickup };
};

// After completeRefund committed: tells the screens and asks for both signatures.
export const announceRefund = async (ctx, { refund, pickup }) => {
  if (!pickup) {
    publishRefundUpdated(refund);
    return;
  }
  // The Refund stands: a failure here is only logged.
  try {
    await announceRefundedPickup(ctx.restaurantId, pickup, () => {
      publishBillRefunded(refund, { refundedCents: pickup.session.pickup.refundedCents });
      publishRefundUpdated(refund);
    });
  } catch (error) {
    logger.error({ restaurantId: String(ctx.restaurantId), refundId: String(refund._id), err: error }, "telling the screens about a refund failed");
    captureException(error);
  }
  await askToSign(ctx, { kind: "ORDER", id: String(pickup.order._id) });
  await askToSign(ctx, { kind: "REFUND", id: String(refund._id) });
};
