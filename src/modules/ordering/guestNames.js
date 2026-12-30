import TableSession, { SESSION_KIND } from "./session.model.js";

export const KEEP_GUEST_NAMES_MS = 30 * 24 * 60 * 60 * 1000;

// Deletes the guest names of Pickups that closed more than 30 days before
// `now`, paid or not, across restaurants. One that never closed (nobody paid
// or discarded it, or it was never handed over) counts from when it was
// opened. The name is only ever on the session, so nothing signed changes.
// Returns how many were deleted.
export const deleteOldGuestNames = async ({ now = new Date() } = {}) => {
  const cutoff = new Date(now.getTime() - KEEP_GUEST_NAMES_MS);
  const result = await TableSession.updateMany(
    {
      kind: SESSION_KIND.PICKUP,
      "pickup.guestName": { $type: "string" },
      $or: [
        { status: "closed", closedAt: { $lt: cutoff } },
        { status: { $ne: "closed" }, openedAt: { $lt: cutoff } },
      ],
    },
    { $unset: { "pickup.guestName": 1 } },
    { timestamps: false }
  ).setOptions({ skipTenant: true });
  return result.modifiedCount;
};
