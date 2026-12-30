import mongoose from "mongoose";
import Payment, { PAYMENT_METHOD } from "./payment.model.js";
import Refund, { REFUND_STATUS } from "./refund.model.js";
import { paidLinesOf } from "./paidLines.js";
import { refundSchema } from "./payment.schemas.js";
import { publishBillRefunded, publishRefundUpdated } from "./events.js";
import { serializeRefund } from "./serialize.js";
import { requestSigning } from "./signing.js";
import { isPickup } from "../ordering/pickup.service.js";
import { announceRefundedPickup, refundPaidPickup } from "../ordering/refundedOrder.js";
import { findSession, touchSession } from "../ordering/session.service.js";
import { AppError, isDuplicateKey } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { captureException, logger } from "../../shared/logger.js";

// Refunds of a paid Pickup (ADR-0012). A Refund is reserved first (`pending`),
// then completed (`done`), which is when it takes effect and is signed. Money
// that staff gave back by hand needs nothing in between, so both happen in
// one transaction.

// The money went back by hand before the Refund is recorded.
const GIVEN_BACK_BY_HAND = [PAYMENT_METHOD.CASH, PAYMENT_METHOD.CARD_TERMINAL];

const findReplay = async (restaurantId, sessionId, clientRefundId, mongoSession = null) => {
  const refund = await Refund.findOne({ restaurantId, clientRefundId }).session(mongoSession);
  if (refund && String(refund.sessionId) !== String(sessionId)) {
    throw new AppError("VALIDATION", "clientRefundId was used for another bill", 400, {
      fields: { clientRefundId: "already used for another bill" },
    });
  }
  return refund;
};

const unavailable = (reason, message) => new AppError("REFUND_UNAVAILABLE", message, undefined, { reason });

// The paid lines that no Refund has taken yet. A failed one gave its back.
const linesLeft = async (payment, mongoSession) => {
  const refunds = await Refund.find({
    restaurantId: payment.restaurantId,
    paymentId: payment._id,
    status: { $ne: REFUND_STATUS.FAILED },
  })
    .session(mongoSession)
    .lean();
  const taken = new Map();
  for (const { productId, quantity } of refunds.flatMap((refund) => refund.lines)) {
    taken.set(String(productId), (taken.get(String(productId)) || 0) + quantity);
  }
  return (await paidLinesOf(payment))
    .map(({ productId, title, quantity, unitPriceCents, vatRate }) => {
      const left = quantity - (taken.get(String(productId)) || 0);
      return { productId, title, quantity: left, unitPriceCents, lineTotalCents: left * unitPriceCents, vatRate };
    })
    .filter((line) => line.quantity > 0);
};

// Saves a `pending` Refund of everything that is left, which reserves it. It
// writes the session first, so two at the same moment conflict and the later
// one sees what the first one took.
const reserveRefund = async (ctx, sessionId, { reason, clientRefundId }, mongoSession) => {
  const { restaurantId } = ctx;
  await touchSession(restaurantId, sessionId, mongoSession);
  const session = await findSession(restaurantId, sessionId, mongoSession);
  if (!isPickup(session)) throw unavailable("TABLE_BILL", "Only a pickup can be refunded");
  const payment = await Payment.findOne({ restaurantId, sessionId }).session(mongoSession).lean();
  if (!payment) throw new AppError("BILL_UNPAID", "The bill is not paid yet");
  if (!GIVEN_BACK_BY_HAND.includes(payment.method)) {
    throw unavailable("PAYMENT_METHOD", "A payment by this method cannot be refunded here yet");
  }
  const lines = await linesLeft(payment, mongoSession);
  if (lines.length === 0) throw new AppError("NOTHING_TO_REFUND", "Everything on this bill is refunded already");
  const [refund] = await Refund.create(
    [
      {
        restaurantId,
        sessionId,
        paymentId: payment._id,
        clientRefundId,
        method: payment.method,
        lines,
        amountCents: lines.reduce((sum, line) => sum + line.lineTotalCents, 0),
        reason,
        refundedBy: ctx.actor?.id,
      },
    ],
    { session: mongoSession }
  );
  return refund;
};

// Makes a `pending` Refund `done` in the caller's transaction, once: the money
// is back with the guest. Its items come off the order and it waits for its
// signature. Returns { refund, pickup } for announceRefund, or null when it
// was not pending any more.
export const completeRefund = async (ctx, refundId, mongoSession) => {
  const { restaurantId } = ctx;
  const refund = await Refund.findOneAndUpdate(
    { _id: refundId, restaurantId, status: REFUND_STATUS.PENDING },
    { $set: { status: REFUND_STATUS.DONE, refundedAt: new Date(), tse: { status: "PENDING", retryCount: 0 } } },
    { new: true, session: mongoSession }
  );
  if (!refund) return null;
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
  await logged(ctx, refund, () =>
    announceRefundedPickup(ctx.restaurantId, pickup, () => {
      publishBillRefunded(refund, { refundedCents: pickup.session.pickup.refundedCents });
      publishRefundUpdated(refund);
    })
  );
  await logged(ctx, refund, () => requestSigning({ kind: "ORDER", id: String(pickup.order._id) }));
  await logged(ctx, refund, () => requestSigning({ kind: "REFUND", id: String(refund._id) }));
};

// Refunds everything of a paid Pickup that is not refunded yet. Returns
// { refund, replayed }; a replay is the Refund an earlier request with the same
// clientRefundId made.
export const refundPickup = async (ctx, sessionId, input) => {
  await findSession(ctx.restaurantId, sessionId);
  const payload = parseOrThrow(refundSchema, input);
  let result;
  const mongoSession = await mongoose.startSession();
  try {
    result = await mongoSession.withTransaction(async () => {
      const replay = await findReplay(ctx.restaurantId, sessionId, payload.clientRefundId, mongoSession);
      if (replay) return { refund: replay, replayed: true };
      const reserved = await reserveRefund(ctx, sessionId, payload, mongoSession);
      return { ...(await completeRefund(ctx, reserved._id, mongoSession)), replayed: false };
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    // The same request at the same moment was first.
    const replay = await findReplay(ctx.restaurantId, sessionId, payload.clientRefundId);
    if (!replay) throw error;
    result = { refund: replay, replayed: true };
  } finally {
    await mongoSession.endSession();
  }
  if (!result.replayed) await announceRefund(ctx, result);
  return { refund: serializeRefund(result.refund), replayed: result.replayed };
};

// The bill's Refunds, oldest first. A guest sees only those that are done.
export const listBillRefunds = async (restaurantId, sessionId, { guest = false } = {}) => {
  const refunds = await Refund.find({ restaurantId, sessionId, ...(guest ? { status: REFUND_STATUS.DONE } : {}) })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  return refunds.map((refund) => serializeRefund(refund, { guest }));
};
