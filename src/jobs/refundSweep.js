import { createSweep } from "./createSweep.js";
import { settleDueRefunds } from "../modules/payments/stripeRefund.service.js";

// Every 30 s, asks Stripe about the refunds that are still pending: left by a
// crash or a lost answer, or not finished at Stripe (ADR-0012). Runs only where
// ENABLE_JOBS=true (src/server.js). A run never overlaps the one before it.
export const createRefundSweep = ({
  intervalMs = 30_000,
  batchSize = 20,
  now = () => new Date(),
  settle = settleDueRefunds,
} = {}) =>
  createSweep({
    name: "refund",
    intervalMs,
    run: async () => ({ asked: await settle({ now: now(), limit: batchSize }) }),
  });
