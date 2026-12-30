import { createSweep } from "./createSweep.js";
import { expireCardReaderPayments } from "../modules/payments/cardReaderPaymentEnd.js";

// Every 15 s, ends the card reader payments nobody presented a card for by
// their expiresAt (3 min after the start): the reader is cleared and the
// bill unfreezes with reason EXPIRED. Runs only where ENABLE_JOBS=true
// (src/server.js). A run never overlaps the one before it.
export const createCardReaderExpirySweep = ({
  intervalMs = 15_000,
  batchSize = 50,
  now = () => new Date(),
  expire = expireCardReaderPayments,
} = {}) =>
  createSweep({
    name: "card reader expiry",
    intervalMs,
    run: async () => ({ ended: await expire({ now: now(), limit: batchSize }) }),
  });
