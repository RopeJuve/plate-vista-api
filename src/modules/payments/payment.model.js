import { randomBytes } from "node:crypto";
import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";
import { VAT_RATES } from "../categories/category.model.js";

export const PAYMENT_METHOD = Object.freeze({
  CASH: "CASH",
  CARD_TERMINAL: "CARD_TERMINAL",
  CARD_READER: "CARD_READER",
  ONLINE: "ONLINE",
});
export const PAYMENT_METHODS = Object.values(PAYMENT_METHOD);
export const SIGNATURE_STATUSES = ["PENDING", "SIGNED", "FAILED"];

export const newReceiptToken = () => randomBytes(16).toString("hex");

// The TSE's Kassenbeleg transaction for this payment (ADR-0003), or for a
// Refund (ADR-0012). It is signed after the reply (ADR-0005), so it starts
// PENDING.
export const kassenbelegTseSchema = new Schema(
  {
    status: { type: String, enum: SIGNATURE_STATUSES, default: "PENDING" },
    txId: { type: String },
    revision: { type: Number },
    txNumber: { type: Number },
    timeStart: { type: Date },
    timeEnd: { type: Date },
    signatureValue: { type: String },
    signatureCounter: { type: Number },
    tssSerial: { type: String },
    clientSerial: { type: String },
    qrCodeData: { type: String },
    lastError: { type: String },
    retryCount: { type: Number, default: 0 },
    nextAttemptAt: { type: Date },
    // Set while one signer works on it, so the ping and the sweep never sign
    // the same payment twice.
    lockedUntil: { type: Date },
  },
  { _id: false }
);

// How the guest paid by card (or wallet, PayPal, ...), as Stripe saw it, kept
// when a payment the provider records is recorded, so the receipt never has
// to ask Stripe. `type` is Stripe's payment method type (card, card_present,
// paypal, klarna, ...); the card fields only for cards, and aid,
// applicationLabel and readMethod only for a card taken on a card reader.
// Nothing else about the card is kept.
const cardDetailsSchema = new Schema(
  {
    type: { type: String, required: true },
    brand: { type: String },
    last4: { type: String },
    funding: { type: String },
    wallet: { type: String },
    authorizationCode: { type: String },
    aid: { type: String },
    applicationLabel: { type: String },
    readMethod: { type: String },
    paymentIntentId: { type: String },
    authorizedAt: { type: Date },
  },
  { _id: false }
);

// One line of the bill that was paid (or refunded), at the price and VAT rate
// it was sold at.
export const billLineFields = {
  productId: { type: Schema.Types.ObjectId, required: true },
  title: { type: String, required: true },
  quantity: { type: Number, required: true, min: 1 },
  unitPriceCents: { type: Number, required: true },
  lineTotalCents: { type: Number, required: true },
  vatRate: { type: String, enum: VAT_RATES, required: true },
};
const paidLineSchema = new Schema({ ...billLineFields, orderedAt: { type: Date } }, { _id: false });

const paymentSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
    sessionId: { type: Schema.Types.ObjectId, ref: "TableSession", required: true },
    // Absent when the session has no table (ADR-0010).
    tableId: { type: Schema.Types.ObjectId, ref: "Table" },
    method: { type: String, enum: PAYMENT_METHODS, required: true },
    amountCents: { type: Number, required: true, min: 1 },
    paidAt: { type: Date, required: true },
    paidBy: { type: Schema.Types.ObjectId, ref: "Employee" },
    clientPaymentId: { type: String, required: true },
    receiptToken: { type: String, required: true, default: newReceiptToken },
    // What a Pickup's payment paid for. Its order can change afterwards by a
    // Refund, which the Receipt and the signature must not follow (ADR-0012).
    // Absent for a table: a paid bill there never changes.
    lines: { type: [paidLineSchema], default: undefined },
    tse: { type: kassenbelegTseSchema, default: () => ({}) },
    card: { type: cardDetailsSchema },
  },
  { timestamps: true }
);

// One payment per bill for now: the index is what makes a second, concurrent
// payment fail.
paymentSchema.index({ restaurantId: 1, sessionId: 1 }, { unique: true });
paymentSchema.index({ receiptToken: 1 }, { unique: true });
paymentSchema.index({ restaurantId: 1, clientPaymentId: 1 }, { unique: true });
paymentSchema.index({ restaurantId: 1, "tse.status": 1 });
// The signing sweep looks across restaurants (src/jobs/tseSweep.js).
paymentSchema.index({ "tse.status": 1, "tse.nextAttemptAt": 1 });

paymentSchema.plugin(tenantPlugin);

const Payment = model("Payment", paymentSchema);
export default Payment;
