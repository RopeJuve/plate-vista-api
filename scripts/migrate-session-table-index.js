// Usage: npm run migrate:session-table-index
import "../src/config/load-dotenv.js";
import { connectToDatabase, disconnectDatabase } from "../src/db/db.js";
import { migrateSessionTableIndex } from "../src/db/migrateSessionTableIndex.js";
import { logger } from "../src/shared/logger.js";

try {
  await connectToDatabase();
  logger.info(await migrateSessionTableIndex(), "session table index migration finished");
  await disconnectDatabase();
} catch (error) {
  logger.error({ err: error }, "session table index migration failed");
  process.exit(1);
}
