import { captureException, logger } from "../shared/logger.js";
import { sweepMenuImports } from "../modules/menuImports/menuImport.service.js";

// Every minute, keeps Menu Imports from getting stuck and their files from
// staying around: expires Import Drafts not confirmed within 7 days, retries
// deleting Menu Sources, and reads again drafts whose reading timed out
// (ADR-0009). Runs only where ENABLE_JOBS=true (src/server.js). A run never
// overlaps the one before it.
export const createMenuImportSweep = ({
  intervalMs = 60_000,
  batchSize = 20,
  now = () => new Date(),
  sweep = sweepMenuImports,
} = {}) => {
  let timer = null;
  let running = null;

  const runOnce = async () => {
    if (running) return { skipped: true };
    running = sweep({ now: now(), limit: batchSize });
    try {
      return { skipped: false, ...(await running) };
    } finally {
      running = null;
    }
  };

  const tick = () => {
    runOnce().catch((error) => {
      logger.error({ err: error }, "menu import sweep failed");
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
