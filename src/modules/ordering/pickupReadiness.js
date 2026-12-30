import TableSession, { OPEN_SESSION_PER_TABLE_INDEX } from "./session.model.js";
import { AppError } from "../../shared/errors.js";
import { captureException, logger } from "../../shared/logger.js";

// Whether this database can hold Pickups. The index that allowed one open
// session per table before Pickups existed counts every open session without a
// table as the same table, so with it only one Pickup can be open at a time, at
// all restaurants together (ADR-0010). Only a person drops it, with
// `npm run migrate:session-table-index`: an older version of the API may still
// run and need it, and one that starts later makes it again.

const isUniqueOnTable = ({ key, unique }) => unique && Object.keys(key).join() === "tableId";

// The names of such indexes on the sessions.
export const findOldSessionTableIndexes = async () => {
  try {
    const indexes = await TableSession.collection.indexes();
    return indexes.filter((index) => isUniqueOnTable(index) && index.name !== OPEN_SESSION_PER_TABLE_INDEX.options.name).map(({ name }) => name);
  } catch (error) {
    // No collection yet, so no index either.
    if (error?.codeName === "NamespaceNotFound") return [];
    throw error;
  }
};

// How long a "yes" is believed, so that hardly any request asks the database. A
// "no" is never kept: Pickups work as soon as the migration ran.
const READY_FOR_MS = 60_000;
const REPORT_EVERY_MS = 60_000;
let readyUntil = 0;
let reportedAt = 0;

const report = (indexes) => {
  if (Date.now() - reportedAt < REPORT_EVERY_MS) return;
  reportedAt = Date.now();
  const error = new Error("Pickups are refused: the old session index exists; run npm run migrate:session-table-index");
  logger.error({ indexes, err: error }, error.message);
  captureException(error);
};

export const canTakePickups = async () => {
  if (Date.now() < readyUntil) return true;
  const indexes = await findOldSessionTableIndexes();
  if (indexes.length > 0) {
    report(indexes);
    return false;
  }
  readyUntil = Date.now() + READY_FOR_MS;
  return true;
};

// A write hit the old index though canTakePickups said it was gone.
export const forgetPickupReadiness = () => {
  readyUntil = 0;
};

export const pickupUnavailable = () =>
  new AppError("PICKUP_UNAVAILABLE", "Pickup orders cannot be taken right now: this server still has to be set up for them");
