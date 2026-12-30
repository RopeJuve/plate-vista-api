import mongoose from "mongoose";
import Payment, { PAYMENT_METHOD } from "./payment.model.js";
import Refund, { REFUND_STATUS, TOOK_EFFECT } from "./refund.model.js";
import { paidLinesOf } from "./paidLines.js";
import { refundSchema } from "./payment.schemas.js";
import { announceRefund, completeRefund } from "./refundEffect.js";
import { firstCheckAt, settleRefund } from "./stripeRefund.service.js";
import { stripeAccountOf } from "./stripeContext.js";
import { serializeRefund } from "./serialize.js";
import { assertRefundsConfigured } from "../payouts/stripe.js";
import { findLabelSessions, namedBillLabelOf } from "../ordering/billLabel.js";
import { isPickup } from "../ordering/pickup.service.js";
import { findSession, touchSession } from "../ordering/session.service.js";
import { AppError, isDuplicateKey } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";

// Refunds of a paid Pickup (ADR-0012). A Refund is reserved first (`pending`),
// then completed (`done`), which is when it takes effect and is signed
// (refundEffect.js). Money that staff gave back by hand needs nothing in
// between, so both happen in one transaction; Stripe is asked after the first
// one committed (stripeRefund.service.js).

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

// A Refund has its lines while it is pending or done, and for good once it took
// effect. One that failed before that gave them back.
const HAS_ITS_LINES = Object.freeze({ $or: [{ status: { $ne: REFUND_STATUS.FAILED } }, TOOK_EFFECT] });

// The paid lines, one per item, with what no Refund has taken yet.
const withQuantityLeft = async (payment, mongoSession = null) => {
  const refunds = await Refund.find({ restaurantId: payment.restaurantId, paymentId: payment._id, ...HAS_ITS_LINES })
    .session(mongoSession)
    .lean();
  const taken = new Map();
  for (const { productId, quantity } of refunds.flatMap((refund) => refund.lines)) {
    taken.set(String(productId), (taken.get(String(productId)) || 0) + quantity);
  }
  return (await paidLinesOf(payment)).map(({ productId, title, quantity, unitPriceCents, vatRate }) => {
    const left = quantity - (taken.get(String(productId)) || 0);
    return { productId, title, quantity: left, unitPriceCents, lineTotalCents: left * unitPriceCents, vatRate };
  });
};

const linesLeft = async (payment, mongoSession) =>
  (await withQuantityLeft(payment, mongoSession)).filter((line) => line.quantity > 0);

const sumOf = (lines) => lines.reduce((sum, line) => sum + line.lineTotalCents, 0);

// The lines for a new Refund: `asked` ({ productId, quantity } each), or
// everything that is left. Less left than asked for refuses all of it, so the
// owner never gives back something else than they chose.
const linesToRefund = (paid, asked) => {
  const left = paid.filter((line) => line.quantity > 0);
  if (left.length === 0) throw new AppError("NOTHING_TO_REFUND", "Everything on this bill is refunded already, or being refunded");
  if (!asked) return left;
  const chosen = asked.map(({ productId, quantity }) => {
    const line = paid.find((entry) => String(entry.productId) === productId);
    if (!line) {
      throw new AppError("VALIDATION", "lines names an item that is not on this bill", 400, {
        fields: { lines: "names an item that is not on this bill" },
      });
    }
    return { line, quantity };
  });
  const short = chosen.filter(({ line, quantity }) => quantity > line.quantity);
  if (short.length > 0) {
    throw new AppError("NOTHING_TO_REFUND", "Less is left to refund of these items than was asked for", undefined, {
      lines: short.map(({ line }) => ({ productId: String(line.productId), quantityLeft: line.quantity })),
    });
  }
  return chosen.map(({ line, quantity }) => ({ ...line, quantity, lineTotalCents: quantity * line.unitPriceCents }));
};

const areAllLeft = (lines, left) =>
  lines.every((line) => left.some(({ productId, quantity }) => String(productId) === String(line.productId) && quantity >= line.quantity));

// Saves a `pending` Refund of the asked lines, or of everything that is left,
// which reserves them. It
// writes the session first, so two at the same moment conflict and the later
// one sees what the first one took.
const reserveRefund = async (ctx, sessionId, { reason, clientRefundId, lines: asked }, mongoSession) => {
  const { restaurantId } = ctx;
  await touchSession(restaurantId, sessionId, mongoSession);
  const session = await findSession(restaurantId, sessionId, mongoSession);
  if (!isPickup(session)) throw unavailable("TABLE_BILL", "Only a pickup can be refunded");
  const payment = await Payment.findOne({ restaurantId, sessionId }).session(mongoSession).lean();
  if (!payment) throw new AppError("BILL_UNPAID", "The bill is not paid yet");
  const byHand = GIVEN_BACK_BY_HAND.includes(payment.method);
  if (!byHand) {
    if (!(await stripeAccountOf(restaurantId))) {
      throw unavailable("PAYMENT_METHOD", "There is no Payout Account to refund this payment from");
    }
    assertRefundsConfigured();
  }
  const lines = linesToRefund(await withQuantityLeft(payment, mongoSession), asked);
  const amountCents = sumOf(lines);
  if (amountCents === 0) throw new AppError("NOTHING_TO_REFUND", "These items were free: there is no money to give back");
  const [refund] = await Refund.create(
    [
      {
        restaurantId,
        sessionId,
        paymentId: payment._id,
        clientRefundId,
        method: payment.method,
        lines,
        amountCents,
        reason,
        refundedBy: ctx.actor?.id,
        ...(byHand ? {} : { stripe: { attempt: 1, nextCheckAt: firstCheckAt() } }),
      },
    ],
    { session: mongoSession }
  );
  return refund;
};

// Has Stripe settle the Refund as far as it can now, and reads what became of it.
const settled = async ({ restaurantId }, refundId) => {
  await settleRefund(refundId);
  return Refund.findOne({ _id: refundId, restaurantId }).lean();
};

// Refunds the items of a paid Pickup that `input.lines` names, or everything
// that is not refunded yet. Returns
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
      if (reserved.stripe) return { refund: reserved, replayed: false };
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
  let { refund } = result;
  if (!result.replayed) {
    if (refund.stripe) refund = await settled(ctx, refund._id);
    else await announceRefund(ctx, result);
  }
  return { refund: serializeRefund(refund), replayed: result.replayed };
};

// Makes a `failed` Refund `pending` for another attempt at Stripe. It writes the
// session first, as reserveRefund does: one that had not taken effect gave its
// lines back, so it must get them again before anybody else does.
const reopenRefund = async (ctx, refund, mongoSession) => {
  const { restaurantId } = ctx;
  await touchSession(restaurantId, refund.sessionId, mongoSession);
  const failed = await Refund.findOne({ _id: refund._id, restaurantId, status: REFUND_STATUS.FAILED }).session(mongoSession).lean();
  // The same click a moment ago was first.
  if (!failed) return;
  if (!failed.tse) {
    const payment = await Payment.findOne({ _id: failed.paymentId, restaurantId }).session(mongoSession).lean();
    if (!areAllLeft(failed.lines, await linesLeft(payment, mongoSession))) {
      throw new AppError("NOTHING_TO_REFUND", "Another refund has these items");
    }
  }
  await Refund.updateOne(
    { _id: failed._id, restaurantId, status: REFUND_STATUS.FAILED },
    {
      $set: { status: REFUND_STATUS.PENDING, "stripe.nextCheckAt": firstCheckAt(), "stripe.checks": 0 },
      $inc: { "stripe.attempt": 1 },
      $unset: { failure: 1, "stripe.refundId": 1 },
    }
  ).session(mongoSession);
};

// Sends the money of a `failed` Refund again, or asks Stripe now about a
// `pending` one. Returns the Refund as it is afterwards.
export const retryRefund = async (ctx, sessionId, refundId) => {
  const { restaurantId } = ctx;
  const refund = mongoose.isValidObjectId(refundId) ? await Refund.findOne({ _id: refundId, restaurantId, sessionId }).lean() : null;
  if (!refund) throw new AppError("NOT_FOUND", "Not found", 404);
  if (refund.status === REFUND_STATUS.DONE) return serializeRefund(refund);
  assertRefundsConfigured();
  if (refund.status === REFUND_STATUS.FAILED) {
    const mongoSession = await mongoose.startSession();
    try {
      await mongoSession.withTransaction(() => reopenRefund(ctx, refund, mongoSession));
    } finally {
      await mongoSession.endSession();
    }
  }
  return serializeRefund(await settled(ctx, refundId));
};

export const ATTENTION_LIST_LIMIT = 100;

// The restaurant's Refunds whose money has not gone back, across bills, newest
// first: `pending` ones, and `failed` ones that can still be retried. One whose
// lines a newer Refund took is over.
export const listRefundsNeedingAttention = async (restaurantId) => {
  const refunds = await Refund.find({ restaurantId, status: { $in: [REFUND_STATUS.PENDING, REFUND_STATUS.FAILED] } })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const payments = await Payment.find({ restaurantId, _id: { $in: refunds.map(({ paymentId }) => paymentId) } }).lean();
  const paymentById = new Map(payments.map((payment) => [String(payment._id), payment]));
  const items = [];
  for (const refund of refunds) {
    if (items.length === ATTENTION_LIST_LIMIT) break;
    const isOver =
      refund.status === REFUND_STATUS.FAILED &&
      !refund.tse &&
      !areAllLeft(refund.lines, await linesLeft(paymentById.get(String(refund.paymentId))));
    if (!isOver) items.push(refund);
  }
  const sessions = await findLabelSessions(restaurantId, items.map(({ sessionId }) => sessionId));
  return {
    items: items.map((refund) => ({
      ...serializeRefund(refund),
      tableNumber: null,
      ...namedBillLabelOf(sessions.get(String(refund.sessionId))),
    })),
  };
};

// The bill's Refunds, oldest first. A guest sees only those that took effect.
export const listBillRefunds = async (restaurantId, sessionId, { guest = false } = {}) => {
  const refunds = await Refund.find({ restaurantId, sessionId, ...(guest ? TOOK_EFFECT : {}) })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  return refunds.map((refund) => serializeRefund(refund, { guest }));
};
