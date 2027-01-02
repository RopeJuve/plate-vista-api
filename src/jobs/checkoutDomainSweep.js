import { createSweep } from "./createSweep.js";
import { registerDueCheckoutDomains } from "../modules/payouts/checkoutDomain.service.js";

// Every minute, registers the guest app's domain on the Payout Accounts that
// can take charges and don't have it yet, because it failed before or the guest
// app moved. Runs only where ENABLE_JOBS=true (src/server.js). A run never
// overlaps the one before it.
export const createCheckoutDomainSweep = ({
  intervalMs = 60_000,
  batchSize = 20,
  now = () => new Date(),
  register = registerDueCheckoutDomains,
} = {}) =>
  createSweep({
    name: "Checkout domain",
    intervalMs,
    run: async () => ({ tried: await register({ now: now(), limit: batchSize }) }),
  });
