import { captureException, logger } from "../shared/logger.js";
import { deleteOldGuestNames } from "../modules/ordering/guestNames.js";

// Every hour, deletes the guest names of Pickups closed more than 30 days
// ago. Runs only where ENABLE_JOBS=true (src/server.js). A run never overlaps
// the one before it.
export const createGuestNameSweep = ({
  intervalMs = 60 * 60_000,
  now = () => new Date(),
  deleteNames = deleteOldGuestNames,
} = {}) => {
  let timer = null;
  let running = null;

  const runOnce = async () => {
    if (running) return { skipped: true };
    running = deleteNames({ now: now() });
    try {
      return { skipped: false, deleted: await running };
    } finally {
      running = null;
    }
  };

  const tick = () => {
    runOnce().catch((error) => {
      logger.error({ err: error }, "guest name sweep failed");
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
