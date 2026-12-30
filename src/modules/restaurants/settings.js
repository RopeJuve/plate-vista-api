// The Restaurant Type and the switches for tables and pickup. The switches
// decide what is possible; the type only sets how they start.
import mongoose from "mongoose";
import Restaurant from "./restaurant.model.js";
import TableSession from "../ordering/session.model.js";
import { LIVE_STATUSES } from "../ordering/session.service.js";
import { AppError } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { DEFAULT_TYPE, settingsChangeSchema } from "./settings.schemas.js";

const FIELDS = "type tablesEnabled pickupEnabled onlinePickupPaused";

// A restaurant stored before these fields existed is a Restaurant with tables.
const serializeSettings = (restaurant) => ({
  type: restaurant.type ?? DEFAULT_TYPE,
  tablesEnabled: restaurant.tablesEnabled ?? true,
  pickupEnabled: restaurant.pickupEnabled ?? false,
  onlinePickupPaused: restaurant.onlinePickupPaused ?? false,
});

const notFound = () => new AppError("NOT_FOUND", "Restaurant not found");

export const getSettings = async (restaurantId) => {
  const restaurant = await Restaurant.findById(restaurantId).select(FIELDS).lean();
  if (!restaurant) throw notFound();
  return serializeSettings(restaurant);
};

const assertOneStaysOn = (change, after) => {
  if (after.tablesEnabled || after.pickupEnabled) return;
  const message = "Keep tables or pickup switched on";
  const fields = Object.fromEntries(
    ["tablesEnabled", "pickupEnabled"].filter((field) => change[field] === false).map((field) => [field, message])
  );
  throw new AppError("VALIDATION", message, 400, { fields });
};

const assertNoTableInUse = async (restaurantId, mongoSession) => {
  const inUse = await TableSession.exists({
    restaurantId,
    tableId: { $exists: true },
    status: { $in: LIVE_STATUSES },
  }).session(mongoSession);
  if (inUse) throw new AppError("TABLES_IN_USE", "Close every open table before switching tables off");
};

// In a transaction, so that two changes at once are checked one after the
// other. Opening a table writes the restaurant too (session.service.js), so
// it cannot slip past the check for tables in use.
export const changeSettings = async (restaurantId, input) => {
  const change = parseOrThrow(settingsChangeSchema, input || {});
  const mongoSession = await mongoose.startSession();
  try {
    return await mongoSession.withTransaction(async () => {
      const restaurant = await Restaurant.findById(restaurantId).select(FIELDS).session(mongoSession).lean();
      if (!restaurant) throw notFound();
      const before = serializeSettings(restaurant);
      const after = { ...before, ...change };
      assertOneStaysOn(change, after);
      if (before.tablesEnabled && !after.tablesEnabled) await assertNoTableInUse(restaurantId, mongoSession);
      await Restaurant.updateOne({ _id: restaurantId }, { $set: after }).session(mongoSession);
      return after;
    });
  } finally {
    await mongoSession.endSession();
  }
};
