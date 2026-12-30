import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";
import { billLineFields, kassenbelegTseSchema, newReceiptToken, PAYMENT_METHODS } from "./payment.model.js";

export const REFUND_STATUS = Object.freeze({ PENDING: "pending", DONE: "done", FAILED: "failed" });

// Money given back on a Payment (GLOSSARY.md, Refund; ADR-0012): never a
// change to the Payment, and not a Late Payment (OnlinePaymentRefund). A
// `pending` one reserves its lines and has no other effect yet. It takes
// effect when it is `done`: only then does it have a `tse` part to sign.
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
    receiptToken: { type: String, required: true, default: newReceiptToken },
    tse: { type: kassenbelegTseSchema },
  },
  { timestamps: true }
);

refundSchema.index({ restaurantId: 1, clientRefundId: 1 }, { unique: true });
refundSchema.index({ receiptToken: 1 }, { unique: true });
refundSchema.index({ restaurantId: 1, sessionId: 1 });
refundSchema.index({ paymentId: 1 });
refundSchema.index({ restaurantId: 1, "tse.status": 1 });
// The signing sweep looks across restaurants (src/jobs/tseSweep.js).
refundSchema.index({ "tse.status": 1, "tse.nextAttemptAt": 1 });

refundSchema.plugin(tenantPlugin);

const Refund = model("Refund", refundSchema);
export default Refund;
