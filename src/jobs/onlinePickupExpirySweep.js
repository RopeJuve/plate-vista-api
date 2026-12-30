import { createSweep } from "./createSweep.js";
import { expireOnlinePickups } from "../modules/payments/onlinePickupEnd.js";

// Every minute, ends the online Pickups nobody paid by their expiresAt: each
// is closed as abandoned, or released when Stripe says it was paid after all.
// Runs only where ENABLE_JOBS=true (src/server.js). A run never overlaps the
// one before it, and goes on where that one stopped.
export const createOnlinePickupExpirySweep = ({
  intervalMs = 60_000,
  batchSize = 50,
  now = () => new Date(),
  expire = expireOnlinePickups,
} = {}) => {
  let after = null;
  return createSweep({
    name: "online Pickup expiry",
    intervalMs,
    run: async () => {
      const { ended, next } = await expire({ now: now(), limit: batchSize, after });
      after = next;
      return { ended };
    },
  });
};
