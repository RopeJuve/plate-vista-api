import { createSweep } from "./createSweep.js";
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
} = {}) =>
  createSweep({
    name: "menu import",
    intervalMs,
    run: () => sweep({ now: now(), limit: batchSize }),
  });
