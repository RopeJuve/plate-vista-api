import { REFUND_STATUS } from "./refund.model.js";
import { toIso as iso } from "../../shared/iso.js";

// How the guest paid by card, as kept on the Payment (`card`): the contract's
// paymentDetails, with only the fields Stripe gave. null when none was kept.
export const serializePaymentDetails = (card) => {
  if (!card?.type) return null;
  const fields = {
    type: card.type,
    brand: card.brand,
    last4: card.last4,
    funding: card.funding,
    wallet: card.wallet,
    authorizationCode: card.authorizationCode,
    aid: card.aid,
    applicationLabel: card.applicationLabel,
    readMethod: card.readMethod,
    transactionId: card.paymentIntentId,
    authorizedAt: iso(card.authorizedAt),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));
};

export const serializePayment = (payment) => {
  if (!payment) return null;
  const source = payment.toObject ? payment.toObject() : payment;
  return {
    id: String(source._id),
    sessionId: String(source.sessionId),
    method: source.method,
    amountCents: source.amountCents,
    paidAt: iso(source.paidAt),
    receiptToken: source.receiptToken,
    signature: { status: source.tse?.status || "PENDING" },
    // Card reader payments only (the contract); online details are on the receipt.
    paymentDetails: source.method === "CARD_READER" ? serializePaymentDetails(source.card) : null,
  };
};

const serializeRefundSignature = ({ status, waitsForPayment }) => ({
  status,
  ...(waitsForPayment && status !== "SIGNED" ? { waitsFor: "PAYMENT" } : {}),
});

// The contract's Refund. A guest's says nothing about why, by whom, its
// signature, or what went wrong with it.
export const serializeRefund = (refund, { guest = false } = {}) => ({
  id: String(refund._id),
  sessionId: String(refund.sessionId),
  paymentId: String(refund.paymentId),
  status: refund.status,
  method: refund.method,
  lines: refund.lines.map((line) => ({
    productId: String(line.productId),
    title: line.title,
    quantity: line.quantity,
    unitPriceCents: line.unitPriceCents,
    lineTotalCents: line.lineTotalCents,
    vatRate: line.vatRate,
  })),
  amountCents: refund.amountCents,
  createdAt: iso(refund.createdAt),
  refundedAt: iso(refund.refundedAt),
  receiptToken: refund.receiptToken,
  ...(guest
    ? {}
    : {
        reason: refund.reason,
        refundedBy: refund.refundedBy ? String(refund.refundedBy) : null,
        signature: refund.tse ? serializeRefundSignature(refund.tse) : null,
        pendingReason: refund.status === REFUND_STATUS.PENDING ? (refund.pendingReason ?? "UNCONFIRMED") : null,
        failure:
          refund.status === REFUND_STATUS.FAILED && refund.failure
            ? { reason: refund.failure.reason, message: refund.failure.message, failedAt: iso(refund.failure.at) }
            : null,
      }),
});
