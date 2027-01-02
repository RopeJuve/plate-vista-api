// Refuses guests who order for themselves outside Opening Hours (GLOSSARY.md).
// Staff are never asked.
import Restaurant from "./restaurant.model.js";
import { openingStatus } from "./openingHours.js";
import { serializePublicProfile } from "./profile.js";
import { AppError } from "../../shared/errors.js";

// By the hours and timezone guests are shown.
export const openingStatusOf = (restaurant) => openingStatus(serializePublicProfile(restaurant), Date.now());

export const assertOpenForGuests = async (restaurantId, mongoSession) => {
  const restaurant = await Restaurant.findById(restaurantId)
    .select("settings.timezone profile.openingHours")
    .session(mongoSession)
    .lean();
  const { open, nextOpensAt } = openingStatusOf(restaurant);
  if (!open) throw new AppError("RESTAURANT_CLOSED", "This restaurant is closed right now", undefined, { nextOpensAt });
};
