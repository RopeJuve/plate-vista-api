import Table from "./table.model.js";

// The table number of each of the restaurant's tables given, by table id. An
// absent id (a session without a table, ADR-0010) is left out.
export const tableNumbersOf = async (restaurantId, tableIds, mongoSession = null) => {
  const ids = [...new Set(tableIds.filter(Boolean).map(String))];
  if (ids.length === 0) return new Map();
  const tables = await Table.find({ restaurantId, _id: { $in: ids } })
    .select("tableNumber")
    .session(mongoSession)
    .lean();
  return new Map(tables.map((table) => [String(table._id), table.tableNumber]));
};

// One table's number; null without a table, or when the table is gone.
export const tableNumberOf = async (restaurantId, tableId) =>
  (await tableNumbersOf(restaurantId, [tableId])).get(String(tableId)) ?? null;
