import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";
import { STATIONS, VAT_RATES } from "../categories/category.model.js";

// A `confirmed` draft is no longer open: its items are on the menu, and the
// next import replaces it.
export const DRAFT_STATUSES = ["reading", "ready", "failed", "confirmed"];
// Why a draft is `failed`: the menu reader found no menu items, Claude could
// not be used (no API key, or its key, billing or spending limit refused), or
// the read failed otherwise.
export const FAILURE_REASONS = ["no_items", "unavailable", "error"];
// What a Menu Source is (GLOSSARY.md): a photo of the menu, a PDF or a spreadsheet.
export const SOURCE_KINDS = ["photo", "pdf", "spreadsheet"];
// An Import Draft not confirmed within this time is discarded (GLOSSARY.md).
export const DRAFT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const sourceSchema = new Schema(
  {
    url: { type: String, required: true },
    kind: { type: String, enum: SOURCE_KINDS, required: true },
    bytes: { type: Number, required: true },
    name: { type: String, required: true },
    // A PDF's page count, as Cloudinary reported it on upload.
    pages: { type: Number },
  },
  { _id: false }
);

// What confirming does with an item whose title is already on the menu
// (GLOSSARY.md, Import Draft): an active match is skipped or updated, an
// archived one restored.
export const ACTIVE_DUPLICATE_ACTIONS = ["skip", "update"];
export const DUPLICATE_ACTIONS = [...ACTIVE_DUPLICATE_ACTIONS, "restore"];

// The menu item whose title matches the draft item's, ignoring case and
// surrounding whitespace, archived ones included.
const duplicateSchema = new Schema(
  {
    menuItemId: { type: Schema.Types.ObjectId, ref: "MenuItem", required: true },
    archived: { type: Boolean, required: true },
    action: { type: String, enum: DUPLICATE_ACTIONS, required: true },
  },
  { _id: false }
);

const itemSchema = new Schema(
  {
    title: { type: String, required: true },
    description: { type: String, default: null },
    // Null when the menu prints no price; the reviewer must add one.
    priceCents: { type: Number, default: null },
    // The suggested existing category or one of the draft's proposed
    // categories, or null when none fits.
    categoryId: { type: Schema.Types.ObjectId, ref: "Category", default: null },
    // False when the reviewer left the item out: confirming skips it.
    included: { type: Boolean, default: true },
    // Null when no menu item has this title.
    duplicate: { type: duplicateSchema, default: null },
  }
);

// A heading that fits none of the restaurant's categories (GLOSSARY.md,
// Import Draft). Confirming the draft creates it, with this id, when an
// included item uses it; the reviewer must confirm it first.
const proposedCategorySchema = new Schema({
  name: { type: String, required: true },
  station: { type: String, enum: STATIONS, required: true },
  vatRate: { type: String, enum: VAT_RATES, required: true },
  // True once the reviewer has confirmed its name, Station and VAT Rate.
  confirmed: { type: Boolean, default: false },
});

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
    proposedCategories: { type: [proposedCategorySchema], default: [] },
    // Set when the draft is `failed`.
    failureReason: { type: String, enum: FAILURE_REASONS, default: null },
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
