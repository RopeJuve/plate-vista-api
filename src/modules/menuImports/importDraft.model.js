import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";

// A `confirmed` draft is no longer open: its items are on the menu, and the
// next import replaces it.
export const DRAFT_STATUSES = ["reading", "ready", "failed", "confirmed"];
export const SOURCE_KINDS = ["photo"];
// An Import Draft not confirmed within this time is discarded (GLOSSARY.md).
export const DRAFT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const sourceSchema = new Schema(
  {
    url: { type: String, required: true },
    kind: { type: String, enum: SOURCE_KINDS, required: true },
    bytes: { type: Number, required: true },
    name: { type: String, required: true },
  },
  { _id: false }
);

const itemSchema = new Schema(
  {
    title: { type: String, required: true },
    description: { type: String, default: null },
    // Null when the menu prints no price; the reviewer must add one.
    priceCents: { type: Number, default: null },
    // The suggested existing category, or null when none fits.
    categoryId: { type: Schema.Types.ObjectId, ref: "Category", default: null },
    // False when the reviewer left the item out: confirming skips it.
    included: { type: Boolean, default: true },
  }
);

// The menu items a Menu Import found, waiting for review (GLOSSARY.md). A
// restaurant has at most one: the unique index makes a second start fail even
// when two race. Expired, failed and confirmed drafts are removed before a new
// one starts.
const importDraftSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
    status: { type: String, enum: DRAFT_STATUSES, required: true, default: "reading" },
    sources: { type: [sourceSchema], required: true },
    items: { type: [itemSchema], default: [] },
    expiresAt: { type: Date, required: true },
    // Set by the reader that claimed the draft; another reader leaves it alone
    // until this has passed.
    readLockedUntil: { type: Date, default: null },
    // How many readers have claimed the draft; the sweep gives up after a few.
    readAttempts: { type: Number, default: 0 },
  },
  { timestamps: true }
);

importDraftSchema.index({ restaurantId: 1 }, { unique: true });
importDraftSchema.plugin(tenantPlugin);

const ImportDraft = model("ImportDraft", importDraftSchema);
export default ImportDraft;
