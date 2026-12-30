import { z } from "zod";

export const RESTAURANT_TYPES = ["restaurant", "imbiss"];
export const DEFAULT_TYPE = "restaurant";

// How the switches start at registration.
export const switchesFor = (type) =>
  type === "imbiss"
    ? { tablesEnabled: false, pickupEnabled: true }
    : { tablesEnabled: true, pickupEnabled: false };

const onOrOff = z.boolean({ error: "Must be on or off" }).optional();

export const settingsChangeSchema = z.object({
  type: z.enum(RESTAURANT_TYPES, { error: "Type must be restaurant or imbiss" }).optional(),
  tablesEnabled: onOrOff,
  pickupEnabled: onOrOff,
  onlinePickupPaused: onOrOff,
});
