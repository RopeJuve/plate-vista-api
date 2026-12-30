import Refund, { REFUND_STATUS } from "./refund.model.js";
import { publishBillRefunded, publishRefundUpdated } from "./events.js";
import { isPaymentUnsigned } from "./refundSignature.js";
import { requestSigning } from "./signing.js";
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

// The Refund stands from here on: what fails is logged, and the sweep signs
// what was not asked for (ADR-0005).
const logged = async (ctx, refund, work) => {
  try {
    await work();
  } catch (error) {
    logger.error({ restaurantId: String(ctx.restaurantId), refundId: String(refund._id), err: error }, "following up a refund failed");
    captureException(error);
  }
};

// After completeRefund committed: tells the screens and asks for both signatures.
export const announceRefund = async (ctx, { refund, pickup }) => {
  if (!pickup) {
    publishRefundUpdated(refund);
    return;
  }
  await logged(ctx, refund, () =>
    announceRefundedPickup(ctx.restaurantId, pickup, () => {
      publishBillRefunded(refund, { refundedCents: pickup.session.pickup.refundedCents });
      publishRefundUpdated(refund);
    })
  );
  await logged(ctx, refund, () => requestSigning({ kind: "ORDER", id: String(pickup.order._id) }));
  await logged(ctx, refund, () => requestSigning({ kind: "REFUND", id: String(refund._id) }));
};
