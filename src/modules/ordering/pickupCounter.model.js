import { Schema, model } from "mongoose";
import { tenantPlugin } from "../../shared/tenantPlugin.js";

// The last Pickup Number given out per restaurant and business day. The _id is
// built from both, so there is one counter for each without another index.
const pickupCounterSchema = new Schema({
  _id: { type: String },
  restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
  last: { type: Number, required: true },
});

pickupCounterSchema.plugin(tenantPlugin);

const PickupCounter = model("PickupCounter", pickupCounterSchema);
export default PickupCounter;
