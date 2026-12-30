import { captureException, logger } from "../shared/logger.js";
import { settleDueRefunds } from "../modules/payments/stripeRefund.service.js";

// Every 30 s, asks Stripe about the refunds that are still pending: left by a
// crash or a lost answer, or not finished at Stripe (ADR-0012). Runs only where
// ENABLE_JOBS=true (src/server.js). A run never overlaps the one before it.
export const createRefundSweep = ({
  intervalMs = 30_000,
  batchSize = 20,
  now = () => new Date(),
  settle = settleDueRefunds,
} = {}) => {
  let timer = null;
  let running = null;

  const runOnce = async () => {
    if (running) return { skipped: true };
    running = settle({ now: now(), limit: batchSize });
    try {
      return { skipped: false, asked: await running };
    } finally {
      running = null;
    }
  };

  const tick = () => {
    runOnce().catch((error) => {
      logger.error({ err: error }, "refund sweep failed");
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
