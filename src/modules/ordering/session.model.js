import { Schema, model } from "mongoose";
import { customAlphabet } from "nanoid";
import { tenantPlugin } from "../../shared/tenantPlugin.js";

// What guests read to each other to join a table's session. No 0/O or 1/I.
export const newSessionCode = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 4);

// The kinds of payment a bill can be frozen for.
export const PAYMENT_IN_PROGRESS_KIND = Object.freeze({ ONLINE: "online", CARD_READER: "card_reader" });
export const PAYMENT_IN_PROGRESS_KINDS = Object.values(PAYMENT_IN_PROGRESS_KIND);

// Where the guest pays online: Stripe's hosted page, or our own Checkout in the
// guest app (docs/adr/0013-guests-pay-on-our-own-checkout-with-stripes-fields.md).
export const CHECKOUT_KIND = Object.freeze({ HOSTED: "hosted", IN_APP: "in_app" });

// What a session (the Bill) is for: a table's visit, or a Pickup, which has no
// table (docs/adr/0010-a-pickup-is-a-session-without-a-table.md).
export const SESSION_KIND = Object.freeze({ TABLE: "table", PICKUP: "pickup" });

// Where a Pickup was entered: by staff at the counter, or online by the guest.
export const PICKUP_CHANNEL = Object.freeze({ COUNTER: "counter", ONLINE: "online" });

// One attempt to take the bill's payment; see paymentInProgress below.
const attemptFields = {
  kind: { type: String, enum: PAYMENT_IN_PROGRESS_KINDS, required: true },
  attemptId: { type: String, required: true },
  checkoutSessionId: { type: String },
  checkoutKind: { type: String, enum: Object.values(CHECKOUT_KIND) },
  url: { type: String },
  // An in-app Checkout's; whoever has it can pay. Never log or publish it.
  clientSecret: { type: String },
  cardReaderPaymentId: { type: Schema.Types.ObjectId },
  readerId: { type: Schema.Types.ObjectId, ref: "CardReader" },
  readerName: { type: String },
  readerSimulated: { type: Boolean },
  stripeReaderId: { type: String },
  paymentIntentId: { type: String },
  // A retry's earlier PaymentIntent, used again while Stripe still can.
  reusablePaymentIntentId: { type: String },
  retry: { type: Boolean },
  collecting: { type: Boolean },
  amountCents: { type: Number, required: true },
  startedAt: { type: Date },
  expiresAt: { type: Date, required: true },
};

const sessionSchema = new Schema(
  {
    restaurantId: {
      type: Schema.Types.ObjectId,
      ref: "Restaurant",
      required: true,
      index: true,
    },
    kind: { type: String, enum: Object.values(SESSION_KIND), default: SESSION_KIND.TABLE, required: true },
    // Present exactly when the kind is `table`.
    tableId: {
      type: Schema.Types.ObjectId,
      ref: "Table",
      required() {
        return this.kind === SESSION_KIND.TABLE;
      },
      validate: {
        validator(tableId) {
          return tableId == null || this.kind === SESSION_KIND.TABLE;
        },
        message: "a session without a table takes no tableId",
      },
    },
    // Only for the kind `pickup`. The number and its business day come with the
    // Payment, so a Pickup without a number was never paid.
    pickup: {
      type: new Schema(
        {
          channel: { type: String, enum: Object.values(PICKUP_CHANNEL), required: true },
          guestName: { type: String },
          number: { type: Number },
          businessDay: { type: String },
          // The online guest's only key to this Pickup, unguessable; never shown to staff.
          token: { type: String },
          // What its Refunds that are done gave back.
          refundedCents: { type: Number },
        },
        { _id: false }
      ),
      default: undefined,
    },
    status: {
      type: String,
      enum: ["open", "paying", "closed"],
      default: "open",
    },
    openedAt: { type: Date, default: Date.now },
    closedAt: { type: Date },
    lastOrderAt: { type: Date },
    code: { type: String, required: true },
    // Set when an owner or admin closed the table with its bill unpaid.
    unpaidCloseReason: { type: String },
    unpaidClosedBy: { type: Schema.Types.ObjectId, ref: "Employee" },
    // The payment in progress while the session is `paying` (the bill is
    // frozen, GLOSSARY.md): its `kind` and that attempt's data. `attemptId`
    // names this start, so the payment provider sees a retry of the same
    // start as the same request. For `online`, the kind of Checkout it was
    // started as (none: hosted); Stripe's Checkout Session id, the Checkout's
    // url and, in the app, its client secret arrive after the freeze. For
    // `card_reader`, the reader it was sent to (with its name as it was then),
    // our id for the attempt (the contract's CardReaderPayment id), and
    // Stripe's PaymentIntent id, which arrives after the freeze; `collecting`
    // once the reader was told. A retry keeps the CardReaderPayment id and gets
    // a new attemptId.
    paymentInProgress: {
      type: new Schema(attemptFields, { _id: false }),
      default: undefined,
    },
    // The last card reader attempt that failed (declined, or the reader
    // failed), kept on the open bill with why, so staff can see it and
    // retry. A retry or a new start takes its place.
    failedCardReaderPayment: {
      type: new Schema(
        {
          ...attemptFields,
          failure: {
            reason: { type: String, required: true },
            message: { type: String, required: true },
          },
          failedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
  { timestamps: true }
);

// One open session per table. It covers only sessions that have a table: a
// restaurant has many open sessions without one. The name differs from the
// older index's (`tableId_1`, which counted those as one table) so that both
// can exist while migrateSessionTableIndex.js replaces it.
export const OPEN_SESSION_PER_TABLE_INDEX = Object.freeze({
  fields: { tableId: 1 },
  options: {
    name: "tableId_1_open",
    unique: true,
    partialFilterExpression: { status: "open", tableId: { $type: "objectId" } },
  },
});
sessionSchema.index(OPEN_SESSION_PER_TABLE_INDEX.fields, { ...OPEN_SESSION_PER_TABLE_INDEX.options });

// A safeguard: the counter gives each Pickup Number out once (pickup.service.js).
sessionSchema.index(
  { restaurantId: 1, "pickup.businessDay": 1, "pickup.number": 1 },
  { unique: true, partialFilterExpression: { "pickup.number": { $type: "number" } } }
);

sessionSchema.index({ "pickup.token": 1 }, { unique: true, partialFilterExpression: { "pickup.token": { $type: "string" } } });

// For the guest name sweep (guestNames.js): only sessions that still have one.
sessionSchema.index({ "pickup.guestName": 1 }, { partialFilterExpression: { "pickup.guestName": { $type: "string" } } });

sessionSchema.plugin(tenantPlugin);

const TableSession = model("TableSession", sessionSchema);
export default TableSession;
