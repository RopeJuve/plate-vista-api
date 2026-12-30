import { createSweep } from "./createSweep.js";
import { deleteOldGuestNames } from "../modules/ordering/guestNames.js";

// Every hour, deletes the guest names of Pickups closed more than 30 days
// ago. Runs only where ENABLE_JOBS=true (src/server.js). A run never overlaps
// the one before it.
export const createGuestNameSweep = ({
  intervalMs = 60 * 60_000,
  now = () => new Date(),
  deleteNames = deleteOldGuestNames,
} = {}) =>
  createSweep({
    name: "guest name",
    intervalMs,
    run: async () => ({ deleted: await deleteNames({ now: now() }) }),
  });
