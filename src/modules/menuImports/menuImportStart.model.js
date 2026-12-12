import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";

// How long a started Menu Import counts towards the restaurant's limit.
export const IMPORT_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
// Menu Imports a restaurant may start within that window (ADR-0009).
export const IMPORT_LIMIT = 5;

// One Menu Import a restaurant started, kept while it counts towards the
// daily limit. Its Import Draft is replaced by the next import, so the count
// cannot come from drafts. An import whose read found no menu items is removed
// from here: it does not count.
const menuImportStartSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
    draftId: { type: Schema.Types.ObjectId, ref: "ImportDraft", required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

menuImportStartSchema.index({ restaurantId: 1, createdAt: -1 });
menuImportStartSchema.index({ createdAt: 1 }, { expireAfterSeconds: IMPORT_LIMIT_WINDOW_MS / 1000 });
menuImportStartSchema.plugin(tenantPlugin);

const MenuImportStart = model("MenuImportStart", menuImportStartSchema);
export default MenuImportStart;
