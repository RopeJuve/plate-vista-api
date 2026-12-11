import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";

// A Menu Source waiting to be deleted from Cloudinary (ADR-0009). Written in
// the same step that confirms, discards or expires its Import Draft, removed
// once Cloudinary deleted the file; the menu import sweep retries the rest.
const sourceDeletionSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
    url: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
  },
  { timestamps: true }
);

sourceDeletionSchema.index({ updatedAt: 1 });
sourceDeletionSchema.plugin(tenantPlugin);

const SourceDeletion = model("MenuSourceDeletion", sourceDeletionSchema);
export default SourceDeletion;
