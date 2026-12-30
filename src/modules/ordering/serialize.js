import { SESSION_KIND } from "./session.model.js";
import { serializePayment } from "../payments/serialize.js";
import { ticketsOf } from "./tickets.js";
import { toIso } from "../../shared/iso.js";

const idOf = (value) => (value == null ? null : String(value));

const iso = toIso;

export const serializeOrder = (order) => {
  const source = order?.toObject ? order.toObject() : order;
  return {
    _id: idOf(source._id),
    restaurantId: idOf(source.restaurantId),
    sessionId: idOf(source.sessionId),
    tableId: idOf(source.tableId),
    clientOrderId: source.clientOrderId,
    status: source.status,
    held: Boolean(source.held),
    rev: source.rev ?? 1,
    tickets: ticketsOf(source),
    items: (source.items || []).map((item) => ({
      productId: idOf(item.productId),
      title: item.title,
      unitPriceCents: item.unitPriceCents,
      quantity: item.quantity,
      lineTotalCents: item.lineTotalCents,
      notes: item.notes || "",
      station: item.station || "kitchen",
      vatRate: item.vatRate ?? null,
      refundedQuantity: item.refundedQuantity ?? 0,
    })),
    totalCents: source.totalCents,
    createdAt: iso(source.createdAt),
    updatedAt: iso(source.updatedAt),
  };
};

export const serializeSession = (session, tableNumber = null) => {
  const source = session?.toObject ? session.toObject() : session;
  return {
    _id: idOf(source._id),
    // Sessions saved before there were kinds are all a table's.
    kind: source.kind ?? SESSION_KIND.TABLE,
    tableId: idOf(source.tableId),
    tableNumber: tableNumber ?? source.tableNumber ?? null,
    pickupNumber: source.pickup?.number ?? null,
    guestName: source.pickup?.guestName ?? null,
    refundedCents: source.pickup?.refundedCents ?? 0,
    status: source.status,
    openedAt: iso(source.openedAt),
    closedAt: iso(source.closedAt),
  };
};

// A live session as staff screens show it, on the board and in its events.
// Staff see a table's join code so a waiter can tell guests who scan late.
export const serializeBoardSession = (session, { tableNumber = null, payment = null, heldOrder = null } = {}) => {
  const shown = serializeSession(session, tableNumber);
  return {
    ...shown,
    joinCode: shown.kind === SESSION_KIND.PICKUP ? null : session.code,
    payment: serializePayment(payment),
    heldOrder: heldOrder ? serializeOrder(heldOrder) : null,
  };
};
