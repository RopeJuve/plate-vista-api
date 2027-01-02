// Registers the guest app's domain (GUEST_APP_URL) on every Payout Account.
// Safe to run again. Usage: npm run register:checkout-domain
import "../src/config/load-dotenv.js";
import { connectToDatabase, disconnectDatabase } from "../src/db/db.js";
import { registerCheckoutDomainOnAllAccounts } from "../src/modules/payouts/checkoutDomain.service.js";
import { logger } from "../src/shared/logger.js";

try {
  await connectToDatabase();
  const report = await registerCheckoutDomainOnAllAccounts();
  logger.info(report, "Checkout domain registration finished");
  if (report.failed.length > 0) process.exitCode = 1;
  await disconnectDatabase();
} catch (error) {
  logger.error({ err: error }, "Checkout domain registration failed");
  process.exit(1);
}
