import Order, { NOT_HELD } from "./order.model.js";
import TableSession from "./session.model.js";
import { correctionFor, linesToSign } from "./order.signing.js";
import { closeFinishedPickup } from "./pickup.service.js";
import { announceSessionClosed } from "./session.service.js";
import { serializeOrder } from "./serialize.js";
import { stock } from "./stock.js";
import { remainingQuantity, stationOf, ticketFields, ticketsOf } from "./tickets.js";
import { publish } from "../../realtime/events.js";

// What a Refund that is done does to its Pickup (ADR-0012): the only way a
// paid order still changes.

// Shown to the guest too, so it never says the owner's reason.
const CANCEL_REASON = "Refunded";

// Takes the refunded quantities (`lines`: productId, quantity) off the order. A
// ticket with nothing left is cancelled, whatever its progress, unless it
// was handed over already.
const takeOff = (order, lines) => {
  const refunded = new Map(lines.map((line) => [String(line.productId), line.quantity]));
  const items = order.items.map((line) => ({
    ...line,
    refundedQuantity: (line.refundedQuantity || 0) + (refunded.get(String(line.productId)) || 0),
  }));
  const stillWanted = new Set(items.filter((line) => remainingQuantity(line) > 0).map(stationOf));
  const tickets = ticketsOf(order).map((ticket) =>
    ["served", "cancelled"].includes(ticket.status) || stillWanted.has(ticket.station)
      ? ticket
      : { ...ticket, status: "cancelled", cancelReason: CANCEL_REASON }
  );
  return { ...ticketFields({ items }, tickets), refundedInFull: stillWanted.size === 0 };
};

// The TSE's side of it: a correction once the Bestellung is signed. Before
// that the order is fixed as it was paid, so it is signed whole and the
// signer corrects it afterwards.
const signatureChange = (order, after) => {
  const correction = correctionFor({ ...order, ...after });
  if (correction) return { $push: { tseCorrections: correction } };
  if (order.tse && order.tse.status !== "SIGNED" && !order.tse.lines) return { $set: { "tse.lines": linesToSign(order) } };
  return {};
};

// Applies a Refund to the paid Pickup, in the transaction that makes it
// `done`, and closes the Pickup when nothing is left to hand over. Returns
// { session, order, closed } for announceRefundedPickup; `closed` is null
// when this did not close it.
export const refundPaidPickup = async ({ restaurantId, sessionId, lines, amountCents, actor, mongoSession }) => {
  const order = await Order.findOne({ restaurantId, sessionId, ...NOT_HELD }).session(mongoSession).lean();
  if (!order) throw new Error(`Pickup ${sessionId} has no order to refund`);
  const after = takeOff(order, lines);
  const cancelled = after.status === "cancelled" && order.status !== "cancelled";
  const signature = signatureChange(order, after);
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, restaurantId, rev: order.rev },
    {
      $set: {
        ...after,
        ...(cancelled ? { cancelReason: CANCEL_REASON, cancelledBy: actor?.id } : {}),
        ...signature.$set,
      },
      $push: {
        ...(cancelled ? { statusHistory: { status: "cancelled", at: new Date(), byEmployeeId: actor?.id } } : {}),
        ...signature.$push,
      },
      $inc: { rev: 1 },
    },
    { new: true, session: mongoSession }
  );
  if (!updated) throw new Error(`Order ${order._id} changed while it was refunded`);
  await stock.adjust(
    lines.map((line) => ({ productId: line.productId, delta: -line.quantity })),
    restaurantId,
    mongoSession
  );
  const session = await TableSession.findOneAndUpdate(
    { _id: sessionId, restaurantId },
    { $inc: { "pickup.refundedCents": amountCents } },
    { new: true, session: mongoSession }
  );
  const closed = await closeFinishedPickup({ restaurantId, sessionId, mongoSession });
  return { session, order: updated, closed };
};

// After the commit: the stations see what is left of the order, unless the
// Pickup was closed before. `between` publishes what belongs before the close.
export const announceRefundedPickup = (restaurantId, { session, order, closed }, between) => {
  if (session.status !== "closed") {
    publish({
      restaurantId,
      sessionId: String(session._id),
      message: { type: "event", event: "order.updated", data: { order: serializeOrder(order) } },
    });
  }
  between();
  if (closed) announceSessionClosed(restaurantId, closed);
};
