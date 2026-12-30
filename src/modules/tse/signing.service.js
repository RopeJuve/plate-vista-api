import mongoose from "mongoose";
import Payment, { SIGNATURE_STATUSES } from "../payments/payment.model.js";
import Refund from "../payments/refund.model.js";
import { findSignableRefunds, isPaymentUnsigned } from "../payments/refundSignature.js";
import { paidLinesOf } from "../payments/paidLines.js";
import { findDueOrders, isOrderSigned, resetFailedOrder, signOrder } from "../ordering/order.signing.js";
import { centsToDecimal, centsToNegativeDecimal, totalsByVat } from "../payments/money.js";
import { publishPaymentSigned, publishPaymentSignFailed, publishRefundUpdated } from "../payments/events.js";
import { captureException, logger } from "../../shared/logger.js";
import {
  failureFields,
  finishTransaction,
  fromUnix,
  isExpected,
  isPermanent,
  lastErrorText,
  LOCK_MS,
  MAX_AUTO_RETRIES,
  SigningError,
  signingDevice,
} from "./transaction.js";

export { backoffMs, LOCK_MS, MAX_AUTO_RETRIES } from "./transaction.js";

// Signs each payment, and each refund (ADR-0012), as its own Kassenbeleg
// transaction at the restaurant's TSE (ADR-0003), after the reply and on the
// Render server (ADR-0005). The record itself never changes here; only its
// `tse` part does.

const SIGNABLE = SIGNATURE_STATUSES.filter((status) => status !== "SIGNED");

// What can be sent to be signed, as `{ kind, id }`: a payment, a refund, or an
// order with its corrections (src/modules/ordering/order.signing.js).
export const SIGN_KINDS = Object.freeze({ PAYMENT: "PAYMENT", REFUND: "REFUND", ORDER: "ORDER" });

// The lines by VAT rate, built the same way as the guest's Receipt, so the
// signed Kassenbeleg and the Receipt always agree (ADR-0003/0004).
const amountsPerVatRate = (lines, amountCents, { what, decimal }) => {
  const totals = totalsByVat(lines);
  const grossCents = totals.reduce((sum, rate) => sum + rate.grossCents, 0);
  if (grossCents !== amountCents) {
    throw new SigningError(
      `bill lines total ${grossCents} cents but the ${what} is ${amountCents}`,
      { permanent: true }
    );
  }
  return totals.map((rate) => ({ vat_rate: rate.vatRate, amount: decimal(rate.grossCents) }));
};

const receiptSchema = ({ method, amountCents }, lines, { what, decimal }) => ({
  standard_v1: {
    receipt: {
      receipt_type: "RECEIPT",
      amounts_per_vat_rate: amountsPerVatRate(lines, amountCents, { what, decimal }),
      amounts_per_payment_type: [
        {
          payment_type: method === "CASH" ? "CASH" : "NON_CASH",
          amount: decimal(amountCents),
        },
      ],
    },
  },
});

// What is signed with a Kassenbeleg, and what differs between the two. A
// refund is one like a payment's, with negative amounts (ADR-0012). The
// wrappers keep the import cycle with the events harmless whichever module
// loads first.
const KASSENBELEGE = {
  [SIGN_KINDS.PAYMENT]: {
    model: Payment,
    what: "payment",
    schema: async (payment) =>
      receiptSchema(payment, await paidLinesOf(payment), { what: "payment", decimal: centsToDecimal }),
    onSigned: (payment) => publishPaymentSigned(payment),
    onFailed: (payment) => publishPaymentSignFailed(payment),
  },
  [SIGN_KINDS.REFUND]: {
    model: Refund,
    what: "refund",
    schema: async (refund) => receiptSchema(refund, refund.lines, { what: "refund", decimal: centsToNegativeDecimal }),
    onSigned: (refund) => publishRefundUpdated(refund),
    onFailed: (refund) => publishRefundUpdated(refund),
  },
};

// Field names inside the record's `tse` part, for $set / $unset.
const tseFields = (fields) =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) => [`tse.${key}`, value]));

// Takes the record for this signer if nobody else is signing it and it is
// still under the automatic retry limit. The lock time it sets is this
// signer's token: every later write checks it, so a signer whose lock ran
// out can never overwrite what the next one saved.
const claim = (model, id) => {
  const now = new Date();
  return model.findOneAndUpdate(
    {
      _id: id,
      "tse.status": { $in: SIGNABLE },
      "tse.retryCount": { $not: { $gte: MAX_AUTO_RETRIES } },
      $or: [{ "tse.lockedUntil": null }, { "tse.lockedUntil": { $lt: now } }],
    },
    { $set: { "tse.lockedUntil": new Date(now.getTime() + LOCK_MS) }, $unset: { "tse.waitsForPayment": 1 } },
    { new: true }
  )
    .setOptions({ skipTenant: true })
    .lean();
};

// Whether a refund has to wait for its payment's signature, and if so, says so
// on it. It is not claimed and nothing counts as a failed attempt.
const waitsForPayment = async (refundId) => {
  const refund = await Refund.findById(refundId).select("restaurantId paymentId").setOptions({ skipTenant: true }).lean();
  if (!refund || !(await isPaymentUnsigned(refund))) return false;
  const marked = await Refund.findOneAndUpdate(
    {
      _id: refund._id,
      restaurantId: refund.restaurantId,
      "tse.status": { $in: SIGNABLE },
      "tse.waitsForPayment": { $ne: true },
    },
    { $set: { "tse.waitsForPayment": true } },
    { new: true }
  ).lean();
  if (marked) publishRefundUpdated(marked);
  return true;
};

// The payment is signed: so are the refunds that waited for it, oldest first.
// One that is missed here, or fails, is the sweep's.
const signWaitingRefunds = async ({ _id: paymentId, restaurantId }) => {
  try {
    const waiting = await Refund.find({ restaurantId, paymentId, "tse.waitsForPayment": true }).sort({ refundedAt: 1 }).select("_id").lean();
    for (const refund of waiting) await signRecord(SIGN_KINDS.REFUND, refund._id);
  } catch (error) {
    logger.error({ restaurantId: String(restaurantId), paymentId: String(paymentId), err: error }, "signing the refunds of a payment crashed");
    captureException(error);
  }
};

// Signs one payment or refund, and after a payment the refunds that waited for
// it. Returns what signRecord returns; null also for a refund that has to wait.
const signKassenbeleg = async (kind, id) => {
  if (kind === SIGN_KINDS.REFUND && (await waitsForPayment(id))) return null;
  const record = await signRecord(kind, id);
  if (kind === SIGN_KINDS.PAYMENT && record?.tse?.status === "SIGNED") await signWaitingRefunds(record);
  return record;
};

// Signs one payment or refund. Returns its stored state afterwards, or null
// when it was not there to sign (signed already, another signer has it, past
// the retry limit, or the lock ran out before we could save).
// fiskaly errors are recorded on it, never thrown.
const signRecord = async (kind, id) => {
  const { model, what, schema: schemaOf, onSigned, onFailed } = KASSENBELEGE[kind];
  const record = await claim(model, id);
  if (!record) return null;
  const ours = {
    _id: record._id,
    restaurantId: record.restaurantId,
    "tse.lockedUntil": record.tse.lockedUntil,
  };
  const ids = { restaurantId: String(record.restaurantId), [`${what}Id`]: String(record._id) };
  const saveOutcome = async (update) => {
    const saved = await model.findOneAndUpdate(ours, update, { new: true }).lean();
    if (!saved) logger.warn(ids, `${what} signing lost its lock; the newer signer's result stands`);
    return saved;
  };
  const saveTxId = async (txId) => {
    const { matchedCount } = await model.updateOne(ours, { $set: tseFields({ txId }) });
    if (!matchedCount) throw new SigningError("the signing lock ran out before the transaction was saved");
  };

  try {
    const { tssId, clientId } = await signingDevice(record.restaurantId);
    const schema = await schemaOf(record);
    const { tx } = await finishTransaction({
      tssId,
      clientId,
      txId: record.tse.txId,
      saveTxId,
      schema: () => schema,
    });

    const signed = await saveOutcome({
      $set: tseFields({
        status: "SIGNED",
        revision: tx.revision,
        txNumber: tx.number,
        timeStart: fromUnix(tx.time_start),
        timeEnd: fromUnix(tx.time_end),
        signatureValue: tx.signature?.value,
        signatureCounter: tx.signature?.counter,
        tssSerial: tx.tss_serial_number,
        clientSerial: tx.client_serial_number,
        qrCodeData: tx.qr_code_data,
      }),
      $unset: tseFields({ lockedUntil: 1, lastError: 1, nextAttemptAt: 1 }),
    });
    if (signed) onSigned(signed);
    return signed;
  } catch (error) {
    const permanent = isPermanent(error);
    const failed = failureFields(error, record.tse?.retryCount);
    const fields = {
      ...ids,
      retryCount: failed.retryCount,
      permanent,
      status: error?.status,
      code: error?.code,
      fiskalyRequestId: error?.requestId,
      reason: lastErrorText(error),
    };
    if (permanent) logger.error(fields, `${what} signing failed for good; a person has to look`);
    else logger.warn(fields, `${what} signing failed`);
    if (permanent || !isExpected(error)) captureException(error);
    const saved = await saveOutcome({
      $set: tseFields(failed),
      $unset: tseFields({ lockedUntil: 1 }),
    });
    if (saved) onFailed(saved);
    return saved;
  }
};

export const signPayment = (paymentId) => signKassenbeleg(SIGN_KINDS.PAYMENT, paymentId);

// Signs a payment, a refund or an order, whichever the target names.
export const sign = ({ kind, id }) => {
  if (Object.hasOwn(KASSENBELEGE, kind)) return signKassenbeleg(kind, id);
  if (kind === SIGN_KINDS.ORDER) return signOrder(id);
  throw new Error(`Unknown signing kind ${kind}`);
};

// The owner pushes a failed signature through by hand (#29): its retry count
// goes back to 0 first, so the sweep picks it up again if this attempt fails
// too, then it is signed straight away. Returns "SIGNED" or "FAILED", or null
// when the restaurant has no such failed signature.
export const retryFailedSignature = async (restaurantId, { kind, id }) => {
  if (!mongoose.Types.ObjectId.isValid(String(id))) return null;
  if (Object.hasOwn(KASSENBELEGE, kind)) {
    const { model } = KASSENBELEGE[kind];
    const reset = await model.updateOne(
      { _id: id, restaurantId, "tse.status": "FAILED" },
      { $set: { "tse.retryCount": 0 } }
    );
    if (!reset.matchedCount) return null;
    await signKassenbeleg(kind, id);
    const record = await model.findOne({ _id: id, restaurantId }).select("tse.status").lean();
    return record?.tse?.status === "SIGNED" ? "SIGNED" : "FAILED";
  }
  if (kind === SIGN_KINDS.ORDER) {
    if (!(await resetFailedOrder(restaurantId, id))) return null;
    await signOrder(id);
    return (await isOrderSigned(restaurantId, id)) ? "SIGNED" : "FAILED";
  }
  return null;
};

// Signs after the current request has replied; a failure only logs, and the
// sweep tries again.
export const signLater = (target) => {
  setImmediate(() => {
    Promise.resolve()
      .then(() => sign(target))
      .catch((error) => {
        logger.error({ kind: target.kind, id: String(target.id), err: error }, "signing crashed");
        captureException(error);
      });
  });
};

// What the sweep should try now: waiting or failed, due, and not past the
// automatic retry limit. Across restaurants.
const dueAt = (now, maxRetries) => ({
  "tse.status": { $in: SIGNABLE },
  "tse.retryCount": { $not: { $gte: maxRetries } },
  $or: [{ "tse.nextAttemptAt": null }, { "tse.nextAttemptAt": { $lte: now } }],
});
const LONGEST_DUE_FIRST = { "tse.nextAttemptAt": 1, createdAt: 1 };

export const findDuePayments = ({ now = new Date(), limit = 50, maxRetries = MAX_AUTO_RETRIES } = {}) =>
  Payment.find(dueAt(now, maxRetries))
    .sort(LONGEST_DUE_FIRST)
    .limit(limit)
    .select("_id")
    .setOptions({ skipTenant: true })
    .lean();

// Everything the sweep should sign now, payments first, then refunds, then
// orders, at most `limit` together.
export const findDueSignatures = async ({ now = new Date(), limit = 50, maxRetries = MAX_AUTO_RETRIES } = {}) => {
  const payments = await findDuePayments({ now, limit, maxRetries });
  const refunds =
    payments.length < limit
      ? await findSignableRefunds({ due: dueAt(now, maxRetries), sort: LONGEST_DUE_FIRST, limit: limit - payments.length })
      : [];
  const room = limit - payments.length - refunds.length;
  const orders = room > 0 ? await findDueOrders({ now, limit: room, maxRetries }) : [];
  return [
    ...payments.map(({ _id }) => ({ kind: SIGN_KINDS.PAYMENT, id: _id })),
    ...refunds.map(({ _id }) => ({ kind: SIGN_KINDS.REFUND, id: _id })),
    ...orders.map(({ _id }) => ({ kind: SIGN_KINDS.ORDER, id: _id })),
  ];
};
