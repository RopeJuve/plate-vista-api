import mongoose from "mongoose";
import TableSession, { OPEN_SESSION_PER_TABLE_INDEX } from "../modules/ordering/session.model.js";

const isUniqueOnTable = ({ key, unique }) => unique && Object.keys(key).join() === "tableId";

// One open session per table was once enforced by an index that also counted
// every open session without a table as the same table, so a restaurant could
// have only one open Pickup (ADR-0010). This replaces it with the index that
// covers only sessions with a table. The new one is built before the old one
// goes, so tables stay protected throughout. No session is changed. Safe to
// run again: with only the new index there is nothing to replace.
export const migrateSessionTableIndex = async () => {
  const sessions = mongoose.connection.db.collection(TableSession.collection.name);
  const { fields, options } = OPEN_SESSION_PER_TABLE_INDEX;
  await sessions.createIndex(fields, options);
  const old = (await sessions.indexes()).filter((index) => isUniqueOnTable(index) && index.name !== options.name);
  for (const { name } of old) await sessions.dropIndex(name);
  return { replacedIndexes: old.map((index) => index.name) };
};
