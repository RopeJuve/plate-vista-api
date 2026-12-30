import { Schema, model } from "mongoose";
import { newLinkToken } from "../../shared/linkToken.js";
import { tenantPlugin } from "../../shared/tenantPlugin.js";
import { billLineFields, kassenbelegTseSchema, PAYMENT_METHODS } from "./payment.model.js";

export const REFUND_STATUS = Object.freeze({ PENDING: "pending", DONE: "done", FAILED: "failed" });

// A Refund that took effect: off the order and the sales, and signed or
// waiting for it. It stays so for good, also when Stripe reports afterwards
// that the money came back and its status is `failed` (ADR-0012).
export const TOOK_EFFECT = Object.freeze({ "tse.status": { $exists: true } });

// The contract's reasons why a Refund is not done.
const PENDING_REASONS = ["PROCESSING", "INSUFFICIENT_BALANCE", "UNCONFIRMED"];
export const FAILURE_REASONS = [
  "INSUFFICIENT_BALANCE",
  "CARD_LOST_OR_STOLEN",
  "CARD_EXPIRED_OR_CANCELLED",
  "DECLINED",
  "DISPUTED",
  "ALREADY_REFUNDED",
  "CANCELLED",
  "REFUSED",
  "OTHER",
];

// Sending the money back through Stripe (stripeRefund.service.js). `attempt`
// goes up only when a failed Refund is retried; everything learnt from Stripe
// is saved only while the attempt it was about is still the current one.
const stripeSchema = new Schema(
  {
    attempt: { type: Number, required: true, default: 1 },
    // Stripe's id of the refund that `status` tells about. Nothing reads it: it
    // is for a person looking the refund up in Stripe's dashboard.
    refundId: { type: String },
    // Set while one request or sweep is asking Stripe.
    lockedUntil: { type: Date },
    // When the sweep asks about a `pending` one again, and how often it was asked.
    nextCheckAt: { type: Date },
    checks: { type: Number, default: 0 },
  },
  { _id: false }
);

// Like a Payment's, and whether it waits until that one is signed (refundSignature.js).
const refundTseSchema = kassenbelegTseSchema.clone().add({ waitsForPayment: { type: Boolean } });

// Money given back on a Payment (GLOSSARY.md, Refund; ADR-0012): never a
// change to the Payment, and not a Late Payment (OnlinePaymentRefund). A
// `pending` one reserves its lines and has no other effect yet. It takes
// effect when it is first `done`: only then does it have a `tse` part to sign.
const refundSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
    sessionId: { type: Schema.Types.ObjectId, ref: "TableSession", required: true },
    // The TSE's original transaction is this Payment's.
    paymentId: { type: Schema.Types.ObjectId, ref: "Payment", required: true },
    clientRefundId: { type: String, required: true },
    status: { type: String, enum: Object.values(REFUND_STATUS), default: REFUND_STATUS.PENDING, required: true },
    // The Payment's.
    method: { type: String, enum: PAYMENT_METHODS, required: true },
    lines: { type: [new Schema(billLineFields, { _id: false })], required: true },
    amountCents: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    refundedBy: { type: Schema.Types.ObjectId, ref: "Employee" },
    refundedAt: { type: Date },
    receiptToken: { type: String, required: true, default: newLinkToken },
    tse: { type: refundTseSchema },
    // Only when Stripe has to send the money back.
    stripe: { type: stripeSchema },
    pendingReason: { type: String, enum: PENDING_REASONS },
    failure: {
      type: new Schema(
        { reason: { type: String, enum: FAILURE_REASONS, required: true }, message: { type: String, required: true }, at: { type: Date, required: true } },
        { _id: false }
      ),
    },
  },
  { timestamps: true }
);

refundSchema.index({ restaurantId: 1, clientRefundId: 1 }, { unique: true });
refundSchema.index({ receiptToken: 1 }, { unique: true });
refundSchema.index({ restaurantId: 1, sessionId: 1 });
refundSchema.index({ paymentId: 1 });
// The ones that need attention, across bills.
refundSchema.index({ restaurantId: 1, status: 1, createdAt: -1 });
// The refund sweep looks across restaurants (src/jobs/refundSweep.js).
refundSchema.index({ status: 1, "stripe.nextCheckAt": 1 });
refundSchema.index({ restaurantId: 1, "tse.status": 1 });
// The signing sweep looks across restaurants (src/jobs/tseSweep.js).
refundSchema.index({ "tse.status": 1, "tse.nextAttemptAt": 1 });

refundSchema.plugin(tenantPlugin);

const Refund = model("Refund", refundSchema);
export default Refund;
