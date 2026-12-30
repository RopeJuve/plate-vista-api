import TableSession, { SESSION_KIND } from "./session.model.js";

// What a bill is for, wherever a table's number says so (docs/payments-contract.md,
// "Which bill it is"): a table's, or a Pickup's with its Pickup Number. These
// go next to the `tableNumber`, which each caller has from the table.

export const billLabelOf = (session) => ({
  // Sessions saved before there were kinds are all a table's.
  kind: session?.kind ?? SESSION_KIND.TABLE,
  pickupNumber: session?.pickup?.number ?? null,
});

// For staff, where the Pickup may not be paid and so has no number yet: the
// name it is for tells them which one it is.
export const namedBillLabelOf = (session) => ({
  ...billLabelOf(session),
  guestName: session?.pickup?.guestName ?? null,
});

// Which fields of a session a label needs, for a select().
export const LABEL_FIELDS = "kind pickup";

// The sessions with these ids by id, with what their labels need.
export const findLabelSessions = async (restaurantId, sessionIds) => {
  const ids = [...new Set(sessionIds.map(String))];
  if (ids.length === 0) return new Map();
  const sessions = await TableSession.find({ restaurantId, _id: { $in: ids } }).select(LABEL_FIELDS).lean();
  return new Map(sessions.map((session) => [String(session._id), session]));
};
