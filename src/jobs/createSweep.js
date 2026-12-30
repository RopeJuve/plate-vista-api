import { captureException, logger } from "../shared/logger.js";

// A job that runs `run` every `intervalMs` where ENABLE_JOBS=true
// (src/server.js). A run never overlaps the one before it: runOnce then answers
// { skipped: true }, and otherwise what `run` returns with skipped: false. A
// failed run is logged under `name`, and the next one comes as usual.
export const createSweep = ({ name, intervalMs, run }) => {
  let timer = null;
  let running = null;

  const runOnce = async () => {
    if (running) return { skipped: true };
    running = run();
    try {
      return { skipped: false, ...(await running) };
    } finally {
      running = null;
    }
  };

  const tick = () => {
    runOnce().catch((error) => {
      logger.error({ err: error }, `${name} sweep failed`);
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
