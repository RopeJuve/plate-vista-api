import { captureException, logger } from "../shared/logger.js";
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
  let timer = null;
  let running = null;
  let after = null;

  const runOnce = async () => {
    if (running) return { skipped: true };
    running = expire({ now: now(), limit: batchSize, after });
    try {
      const { ended, next } = await running;
      after = next;
      return { skipped: false, ended };
    } finally {
      running = null;
    }
  };

  const tick = () => {
    runOnce().catch((error) => {
      logger.error({ err: error }, "online Pickup expiry sweep failed");
      captureException(error);
    });
  };

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running.catch(() => {});
    },
  };
};
