import mongoose from "mongoose";
import Order, { NOT_HELD } from "./order.model.js";
import { AppError, duplicateKeyOn } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { logger, captureException } from "../../shared/logger.js";
import { publish } from "../../realtime/events.js";
import { priceItems } from "./pricing.js";
import { stock } from "./stock.js";
import { assertTransition } from "./order.transitions.js";
import {
  buildTickets,
  linesOnActiveTickets,
  orderStatusOf,
  stationOf,
  ticketFields,
  ticketsOf,
} from "./tickets.js";
import { defaultVatRate } from "../categories/vatRates.js";
import {
  cancelOrderSchema,
  clientOrderIdTaken,
  createOrderSchema,
  statusOrderSchema,
  updateOrderSchema,
} from "./order.schemas.js";
import TableSession, { PICKUP_CHANNEL } from "./session.model.js";
import {
  announceSessionClosed,
  announceSessionOpened,
  findSession,
  openOrJoinSession,
  touchSession,
} from "./session.service.js";
import {
  assertNotHidden,
  closeFinishedPickup,
  discardPickup,
  isPickup,
  isSessionHidden,
  openPickup,
  publishPickupUpdated,
  saveHeldOrder,
} from "./pickup.service.js";
import { forgetPickupReadiness, pickupUnavailable } from "./pickupReadiness.js";
import { serializeOrder, serializeSession } from "./serialize.js";
import { billLabelOf, findLabelSessions } from "./billLabel.js";
import Payment from "../payments/payment.model.js";
import { serializePayment } from "../payments/serialize.js";
import { askToSign } from "../payments/signing.js";
import Restaurant from "../restaurants/restaurant.model.js";
import { assertOpenForGuests } from "../restaurants/openingGuard.js";
import { isTseActive } from "../tse/tse.service.js";
import { correctionFor, dropsSignature } from "./order.signing.js";

export { serializeOrder };

const runTransaction = async (work) => {
  const mongoSession = await mongoose.startSession();
  try {
    return await mongoSession.withTransaction(() => work(mongoSession));
  } finally {
    await mongoSession.endSession();
  }
};

const publishOrder = (restaurantId, sessionId, event, data) => {
  publish({
    restaurantId,
    sessionId,
    message: { type: "event", event, data },
  });
};

const logFailure = (ctx, sessionId, error) => {
  logger.error(
    {
      restaurantId: ctx.restaurantId,
      sessionId: sessionId || ctx.actor?.sessionId || null,
      requestId: ctx.requestId || null,
      err: error,
    },
    "order failed"
  );
  captureException(error);
};

const billFrozen = () =>
  new AppError("BILL_FROZEN", "A guest is paying this bill online; wait until the payment is done");

// Only an open session takes orders: a paying one is frozen while a guest
// pays online, a closed one is done.
const assertTakesOrders = (session) => {
  if (session.status === "paying") throw billFrozen();
  if (session.status !== "open") throw new AppError("SESSION_CLOSED", "Session is closed");
};

const findOpenSession = async (restaurantId, sessionId, mongoSession) => {
  const session = await findSession(restaurantId, sessionId, mongoSession);
  assertTakesOrders(session);
  return session;
};

const resolvePickup = async (ctx, payload, mongoSession) => {
  if (ctx.actor?.type !== "employee") throw new AppError("FORBIDDEN", "Forbidden");
  if (payload.tableId || payload.sessionId) {
    const message = "A pickup takes no tableId or sessionId";
    throw new AppError("VALIDATION", message, 400, { fields: { pickup: message } });
  }
  const session = await openPickup({
    restaurantId: ctx.restaurantId,
    channel: PICKUP_CHANNEL.COUNTER,
    guestName: payload.pickup.guestName,
    mongoSession,
  });
  return { session, opened: true, tableNumber: null };
};

const resolveSession = async (ctx, payload, mongoSession) => {
  if (payload.pickup) return resolvePickup(ctx, payload, mongoSession);
  if (ctx.actor?.type === "guest") {
    const session = await assertBoundGuestSession(ctx, mongoSession);
    return { session, opened: false, tableNumber: null };
  }
  if (payload.sessionId) {
    await assertNotHidden(ctx.restaurantId, payload.sessionId, mongoSession);
    const session = await findOpenSession(ctx.restaurantId, payload.sessionId, mongoSession);
    return { session, opened: false, tableNumber: null };
  }
  if (payload.tableId) {
    const resolved = await openOrJoinSession(ctx.restaurantId, payload.tableId, mongoSession);
    assertTakesOrders(resolved.session);
    return resolved;
  }
  throw new AppError("VALIDATION", "sessionId or tableId is required", 400, {
    fields: { tableId: "sessionId or tableId is required" },
  });
};

const assertBoundGuestSession = async (ctx, mongoSession) => {
  const session = await findOpenSession(ctx.restaurantId, ctx.actor.sessionId, mongoSession);
  if (ctx.actor.tableId && String(session.tableId) !== String(ctx.actor.tableId)) {
    throw new AppError("FORBIDDEN", "Forbidden");
  }
  return session;
};

const assertTakesMoreOrders = (session) => {
  if (!isPickup(session)) return;
  const message = "A pickup has one order; enter another pickup";
  throw new AppError("VALIDATION", message, 400, { fields: { sessionId: message } });
};

const billUnpaid = () => new AppError("BILL_UNPAID", "The bill is not paid yet");

// Reading the session is not enough: a close that commits while this
// transaction runs touches a different document, so both would commit and the
// order would land in a closed session. Writing the session document makes the
// two transactions conflict; withTransaction retries and re-reads the status.
const touchOpenSession = async (restaurantId, sessionId, mongoSession) => {
  const result = await TableSession.updateOne(
    { _id: sessionId, restaurantId, status: "open" },
    { $set: { lastOrderAt: new Date() } }
  ).session(mongoSession);
  if (result.matchedCount === 0) {
    assertTakesOrders(await findSession(restaurantId, sessionId, mongoSession));
  }
};

// A paid bill takes no more orders or cancellations. Recording a payment writes
// the session document, and so does every change checked here, so a change
// racing a payment conflicts and its retry sees the payment.
export const assertBillUnpaid = async (restaurantId, sessionId, mongoSession) => {
  const paid = await Payment.exists({ restaurantId, sessionId }).session(mongoSession);
  if (paid) throw new AppError("BILL_PAID", "This bill is paid");
};

// A frozen bill takes no cancellations while a guest pays it online. The
// freeze writes the session document too, so a cancel racing it conflicts.
const assertBillNotFrozen = async (restaurantId, sessionId, mongoSession) => {
  const session = await findSession(restaurantId, sessionId, mongoSession);
  if (session.status === "paying") throw billFrozen();
};

const quantityMap = (items, key) => {
  const map = new Map();
  items.forEach((item) => {
    const id = String(item[key]);
    map.set(id, (map.get(id) || 0) + item.quantity);
  });
  return map;
};

// Matches the order only if nothing has changed it since it was read.
const unchanged = (order) => ({
  _id: order._id,
  restaurantId: order.restaurantId,
  rev: order.rev,
});

// The tickets a message is about: the named station's, or without a station
// the ones holding the order back (every ticket, when they are level).
const ticketsFor = (tickets, station) => {
  if (station) {
    const ticket = tickets.find((candidate) => candidate.station === station);
    if (!ticket) throw new AppError("NOT_FOUND", `This order has no ${station} ticket`, 404);
    return [ticket];
  }
  const status = orderStatusOf(tickets);
  return tickets.filter((ticket) => ticket.status === status);
};

const statusChange = (order, station) => ({
  orderId: order._id,
  status: order.status,
  rev: order.rev,
  tickets: order.tickets,
  totalCents: order.totalCents,
  ...(station ? { station } : {}),
});

// Orders of a restaurant with an active TSE wait for their signature; the
// others have none, so ordering never depends on the TSE (ADR-0003).
const signatureFor = async (restaurantId, mongoSession) => {
  const restaurant = await Restaurant.findById(restaurantId)
    .select("tse.setupStep")
    .session(mongoSession)
    .lean();
  return isTseActive(restaurant) ? { tse: { status: "PENDING", retryCount: 0 } } : {};
};

// What a change to an order means for its TSE record: a correction to sign
// when the order is signed already, or no signature at all when it was
// cancelled whole before its Bestellung was started.
const signatureChange = (before, after, { station } = {}) => {
  const order = { ...before, ...after };
  if (dropsSignature(order)) return { update: { $unset: { tse: 1 } }, correction: null };
  const correction = correctionFor(order, { station });
  return { update: correction ? { $push: { tseCorrections: correction } } : {}, correction };
};

// Paying is what sends a Pickup to the kitchen, and nobody can pay 0 €.
const assertCostsSomething = ({ totalCents }) => {
  if (totalCents === 0) throw new AppError("BILL_EMPTY", "This pickup costs nothing, so it can't be paid; add an item with a price");
};

const findExisting = async (restaurantId, clientOrderId) =>
  Order.findOne({ restaurantId, clientOrderId });

// The order an earlier order.create with this clientOrderId placed. An unpaid
// online Pickup's is not told, only that the id is taken.
const replayOf = async (ctx, existing) => {
  if (existing.held && (await isSessionHidden(ctx.restaurantId, existing.sessionId))) {
    throw clientOrderIdTaken();
  }
  return { order: serializeOrder(existing), replayed: true };
};

export const createOrder = async (ctx, input) => {
  let sessionId = ctx.actor?.sessionId || null;
  try {
    const payload = parseOrThrow(createOrderSchema, input);
    sessionId = sessionId || payload.sessionId || null;
    const existing = await findExisting(ctx.restaurantId, payload.clientOrderId);
    if (existing) return await replayOf(ctx, existing);

    let saved;
    let openedMeta = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        saved = await runTransaction(async (mongoSession) => {
          openedMeta = null;
          const resolved = await resolveSession(ctx, payload, mongoSession);
          const session = resolved.session;
          sessionId = String(session._id);
          if (!resolved.opened) {
            await assertBillUnpaid(ctx.restaurantId, session._id, mongoSession);
            assertTakesMoreOrders(session);
          }
          if (ctx.actor?.type === "guest") await assertOpenForGuests(ctx.restaurantId, mongoSession);
          if (resolved.opened) {
            openedMeta = { session, tableNumber: resolved.tableNumber };
          }
          const priced = await priceItems(ctx.restaurantId, payload.items, mongoSession);
          const byEmployeeId = ctx.actor?.type === "employee" ? ctx.actor.id : null;
          if (isPickup(session)) {
            assertCostsSomething(priced);
            const held = await saveHeldOrder({
              restaurantId: ctx.restaurantId,
              sessionId: session._id,
              clientOrderId: payload.clientOrderId,
              priced,
              byEmployeeId,
              mongoSession,
            });
            await touchOpenSession(ctx.restaurantId, session._id, mongoSession);
            return held;
          }
          const [order] = await Order.create(
            [
              {
                restaurantId: ctx.restaurantId,
                tableId: session.tableId,
                sessionId: session._id,
                clientOrderId: payload.clientOrderId,
                userId:
                  (ctx.actor?.type === "guest" || ctx.actor?.type === "user") && ctx.actor.id
                    ? ctx.actor.id
                    : undefined,
                items: priced.items,
                tickets: buildTickets(priced.items),
                totalCents: priced.totalCents,
                status: "pending",
                rev: 1,
                statusHistory: [{ status: "pending", at: new Date(), byEmployeeId }],
                ...(await signatureFor(ctx.restaurantId, mongoSession)),
              },
            ],
            { session: mongoSession }
          );
          await stock.adjust(
            priced.items.map((item) => ({ productId: item.productId, delta: item.quantity })),
            ctx.restaurantId,
            mongoSession
          );
          if (stock.afterSave) await stock.afterSave();
          await touchOpenSession(ctx.restaurantId, session._id, mongoSession);
          return order;
        });
        break;
      } catch (error) {
        const dup = duplicateKeyOn(error);
        if (dup === "clientOrderId" || dup === "unknown") {
          const again = await findExisting(ctx.restaurantId, payload.clientOrderId);
          if (again) return await replayOf(ctx, again);
        }
        if (dup === "tableId" && payload.pickup) {
          // A Pickup has no table: only the old index can have refused it.
          forgetPickupReadiness();
          throw pickupUnavailable();
        }
        if (dup === "tableId" && attempt < 2) continue;
        throw error;
      }
    }

    const order = serializeOrder(saved);
    if (openedMeta) {
      announceSessionOpened(ctx.restaurantId, openedMeta.session, {
        tableNumber: openedMeta.tableNumber,
        heldOrder: saved.held ? saved : null,
      });
    }
    if (!saved.held) publishOrder(ctx.restaurantId, order.sessionId, "order.created", { order });
    if (saved.tse) await askToSign(ctx, { kind: "ORDER", id: String(saved._id) });
    return { order, replayed: false };
  } catch (error) {
    logFailure(ctx, sessionId, error);
    throw error;
  }
};

// The Pickup of a held order being edited, with its guest's name changed when
// the edit gives one (blank: taken off).
const nameHeldPickup = async (ctx, sessionId, change, mongoSession) => {
  const guestName = change?.guestName;
  if (guestName !== undefined) {
    await TableSession.updateOne(
      { _id: sessionId, restaurantId: ctx.restaurantId },
      guestName ? { $set: { "pickup.guestName": guestName } } : { $unset: { "pickup.guestName": 1 } }
    ).session(mongoSession);
  }
  return findSession(ctx.restaurantId, sessionId, mongoSession);
};

export const updateOrder = async (ctx, input) => {
  let sessionId = ctx.actor?.sessionId || null;
  try {
    const payload = parseOrThrow(updateOrderSchema, input);
    let corrected = false;
    let pickup = null;
    const order = await runTransaction(async (mongoSession) => {
      corrected = false;
      pickup = null;
      const current = await Order.findOne({
        _id: payload.orderId,
        restaurantId: ctx.restaurantId,
      }).session(mongoSession);
      if (!current) throw new AppError("NOT_FOUND", "Not found", 404);
      if (current.held) await assertNotHidden(ctx.restaurantId, current.sessionId, mongoSession);
      sessionId = String(current.sessionId);
      if (ctx.actor?.type === "guest" && String(current.sessionId) !== String(ctx.actor.sessionId)) {
        throw new AppError("NOT_FOUND", "Not found", 404);
      }
      if (ctx.actor?.type === "guest") {
        await assertBoundGuestSession(ctx, mongoSession);
      }
      await assertBillUnpaid(ctx.restaurantId, current.sessionId, mongoSession);
      if (ctx.actor?.type === "guest") await assertOpenForGuests(ctx.restaurantId, mongoSession);
      if (payload.pickup && !current.held) {
        const message = "Only an unpaid pickup has a guest name to change";
        throw new AppError("VALIDATION", message, 400, { fields: { pickup: message } });
      }
      // Once any station has started on its ticket the order is locked.
      const started = ticketsOf(current).find((ticket) => ticket.status !== "pending");
      if (started) {
        throw new AppError(
          "INVALID_TRANSITION",
          "Only pending orders can be edited",
          undefined,
          { from: started.status, to: "pending" }
        );
      }
      const priced = await priceItems(ctx.restaurantId, payload.items, mongoSession);
      if (current.held) assertCostsSomething(priced);
      const previous = quantityMap(current.items, "productId");
      const next = quantityMap(priced.items, "productId");
      const productIds = new Set([...previous.keys(), ...next.keys()]);
      const deltas = [...productIds].map((productId) => ({
        productId,
        delta: (next.get(productId) || 0) - (previous.get(productId) || 0),
      }));
      const edited = {
        items: priced.items,
        tickets: buildTickets(priced.items),
        totalCents: priced.totalCents,
      };
      const signature = signatureChange(current.toObject(), edited);
      corrected = Boolean(signature.correction);
      const updated = await Order.findOneAndUpdate(
        unchanged(current),
        {
          $set: edited,
          ...signature.update,
          $inc: { rev: 1 },
        },
        { new: true, session: mongoSession }
      );
      if (!updated) {
        throw new AppError("INVALID_TRANSITION", "Only pending orders can be edited", undefined, {
          from: current.status,
          to: "pending",
        });
      }
      if (!current.held) await stock.adjust(deltas, ctx.restaurantId, mongoSession);
      await touchOpenSession(ctx.restaurantId, current.sessionId, mongoSession);
      if (current.held) pickup = await nameHeldPickup(ctx, current.sessionId, payload.pickup, mongoSession);
      return updated;
    });
    const dto = serializeOrder(order);
    if (pickup) publishPickupUpdated(ctx.restaurantId, pickup, { heldOrder: order });
    else publishOrder(ctx.restaurantId, dto.sessionId, "order.updated", { order: dto });
    if (corrected) await askToSign(ctx, { kind: "ORDER", id: String(order._id) });
    return { order: dto };
  } catch (error) {
    logFailure(ctx, sessionId, error);
    throw error;
  }
};

// Kitchen and bar move their own tickets of one order at the same moment.
// The write only lands on the order as it was read, so the one that comes
// second reads the order again and redoes its checks, instead of failing.
const STATUS_WRITE_ATTEMPTS = 5;

// Writes the moved tickets if nothing changed the order since it was read. An
// order without a table may be a Pickup's, which closes together with its last
// ticket. Returns { updated, closed }, each null when it did not happen.
const writeStatus = async (order, change) => {
  const write = (mongoSession = null) =>
    Order.findOneAndUpdate(unchanged(order), change, { new: true, session: mongoSession });
  if (order.tableId) return { updated: await write(), closed: null };
  return runTransaction(async (mongoSession) => {
    const updated = await write(mongoSession);
    const closed = updated
      ? await closeFinishedPickup({ restaurantId: order.restaurantId, sessionId: order.sessionId, mongoSession })
      : null;
    return { updated, closed };
  });
};

export const changeStatus = async (ctx, input) => {
  let sessionId = ctx.actor?.sessionId || null;
  try {
    const payload = parseOrThrow(statusOrderSchema, input);
    for (let attempt = 1; ; attempt += 1) {
      const order = await Order.findOne({
        _id: payload.orderId,
        restaurantId: ctx.restaurantId,
      });
      if (!order) throw new AppError("NOT_FOUND", "Not found", 404);
      if (ctx.actor?.type !== "employee") {
        throw new AppError("FORBIDDEN", "Forbidden");
      }
      if (order.held) await assertNotHidden(ctx.restaurantId, order.sessionId);
      sessionId = String(order.sessionId);
      if (payload.status === "cancelled") {
        return cancelOrder(ctx, {
          orderId: payload.orderId,
          reason: "Cancelled",
          station: payload.station,
        });
      }
      if (order.held) throw billUnpaid();
      const tickets = ticketsOf(order);
      const moving = ticketsFor(tickets, payload.station);
      if (moving.length === 0) assertTransition("cancelled", payload.status);
      moving.forEach((ticket) => assertTransition(ticket.status, payload.status));
      const from = moving[0].status;
      moving.forEach((ticket) => {
        ticket.status = payload.status;
      });
      const { updated, closed } = await writeStatus(
        order,
        {
          $set: ticketFields(order, tickets),
          $push: {
            statusHistory: {
              status: payload.status,
              at: new Date(),
              byEmployeeId: ctx.actor.id,
              ...(payload.station ? { station: payload.station } : {}),
            },
          },
          $inc: { rev: 1 },
        }
      );
      if (!updated) {
        if (attempt < STATUS_WRITE_ATTEMPTS) continue;
        throw new AppError(
          "INVALID_TRANSITION",
          `Cannot change status from ${from} to ${payload.status}`,
          undefined,
          { from, to: payload.status }
        );
      }
      const dto = serializeOrder(updated);
      publishOrder(
        ctx.restaurantId,
        dto.sessionId,
        "order.statusChanged",
        statusChange(dto, payload.station)
      );
      if (closed) announceSessionClosed(ctx.restaurantId, closed);
      return { order: dto };
    }
  } catch (error) {
    logFailure(ctx, sessionId, error);
    throw error;
  }
};

export const cancelOrder = async (ctx, input) => {
  let sessionId = ctx.actor?.sessionId || null;
  try {
    if (ctx.actor?.type !== "employee" && ctx.actor?.type !== "guest") {
      throw new AppError("FORBIDDEN", "Forbidden");
    }
    const payload = parseOrThrow(cancelOrderSchema, input);
    let corrected = false;
    let discarded = null;
    const order = await runTransaction(async (mongoSession) => {
      corrected = false;
      discarded = null;
      const current = await Order.findOne({
        _id: payload.orderId,
        restaurantId: ctx.restaurantId,
      }).session(mongoSession);
      if (!current) throw new AppError("NOT_FOUND", "Not found", 404);
      if (current.held) await assertNotHidden(ctx.restaurantId, current.sessionId, mongoSession);
      sessionId = String(current.sessionId);
      if (ctx.actor.type === "guest" && String(current.sessionId) !== String(ctx.actor.sessionId)) {
        throw new AppError("NOT_FOUND", "Not found", 404);
      }
      const tickets = ticketsOf(current);
      await assertBillUnpaid(ctx.restaurantId, current.sessionId, mongoSession);
      await assertBillNotFrozen(ctx.restaurantId, current.sessionId, mongoSession);
      await touchSession(ctx.restaurantId, current.sessionId, mongoSession);
      if (ctx.actor.type === "guest") {
        await assertBoundGuestSession(ctx, mongoSession);
        // A guest cancels the whole order, and only before any station started.
        if (payload.station) throw new AppError("FORBIDDEN", "Forbidden");
        const started = tickets.find(
          (ticket) => ticket.status !== "pending" && ticket.status !== "cancelled"
        );
        if (started) {
          throw new AppError(
            "INVALID_TRANSITION",
            `Cannot change status from ${started.status} to cancelled`,
            undefined,
            { from: started.status, to: "cancelled" }
          );
        }
      }
      if (current.held) {
        if (payload.station) throw billUnpaid();
        if (current.status === "cancelled") assertTransition("cancelled", "cancelled");
        discarded = await discardPickup({
          restaurantId: ctx.restaurantId,
          sessionId: current.sessionId,
          actor: ctx.actor,
          mongoSession,
        });
        return discarded.order;
      }
      const cancelling = payload.station
        ? ticketsFor(tickets, payload.station)
        : tickets.filter((ticket) => ticket.status !== "cancelled");
      if (cancelling.length === 0) assertTransition("cancelled", "cancelled");
      cancelling.forEach((ticket) => assertTransition(ticket.status, "cancelled"));
      const stations = new Set(cancelling.map((ticket) => ticket.station));
      await stock.adjust(
        current.items
          .filter((item) => stations.has(stationOf(item)))
          .map((item) => ({ productId: item.productId, delta: -item.quantity })),
        ctx.restaurantId,
        mongoSession
      );
      const reason = payload.reason || "";
      cancelling.forEach((ticket) => {
        ticket.status = "cancelled";
        ticket.cancelReason = reason;
      });
      const fields = ticketFields(current, tickets);
      const wholeOrder = fields.status === "cancelled";
      const signature = signatureChange(current.toObject(), fields, {
        station: cancelling.length === 1 ? cancelling[0].station : undefined,
      });
      corrected = Boolean(signature.correction);
      const updated = await Order.findOneAndUpdate(
        unchanged(current),
        {
          $set: {
            ...fields,
            ...(wholeOrder ? { cancelReason: reason } : {}),
            ...(wholeOrder && ctx.actor.type === "employee" ? { cancelledBy: ctx.actor.id } : {}),
          },
          ...(signature.update.$unset ? { $unset: signature.update.$unset } : {}),
          $push: {
            statusHistory: {
              status: "cancelled",
              at: new Date(),
              byEmployeeId: ctx.actor.type === "employee" ? ctx.actor.id : null,
              ...(payload.station ? { station: payload.station } : {}),
            },
            ...(signature.update.$push || {}),
          },
          $inc: { rev: 1 },
        },
        { new: true, session: mongoSession }
      );
      if (!updated) throw new AppError("NOT_FOUND", "Not found", 404);
      return updated;
    });
    const dto = serializeOrder(order);
    if (discarded) {
      if (discarded.session) announceSessionClosed(ctx.restaurantId, discarded.session);
      return { order: dto };
    }
    publishOrder(ctx.restaurantId, dto.sessionId, "order.statusChanged", {
      ...statusChange(dto, payload.station),
      reason: payload.reason || "",
    });
    if (corrected) await askToSign(ctx, { kind: "ORDER", id: String(order._id) });
    return { order: dto };
  } catch (error) {
    logFailure(ctx, sessionId, error);
    throw error;
  }
};

// Works for open and closed sessions, so a closed table's bill stays readable.
// Pass a Mongo session to read the bill inside a transaction.
export const getSessionBill = async (ctx, sessionId, mongoSession) => {
  const session = await findSession(ctx.restaurantId, sessionId, mongoSession);
  const ordersQuery = Order.findOnBill(ctx.restaurantId, sessionId).lean();
  const paymentQuery = Payment.findOne({ restaurantId: ctx.restaurantId, sessionId }).lean();
  if (mongoSession) {
    ordersQuery.session(mongoSession);
    paymentQuery.session(mongoSession);
  }
  const orders = await ordersQuery;
  const payment = await paymentQuery;
  const totalCents = orders.reduce((sum, order) => sum + order.totalCents, 0);
  return {
    sessionId: String(sessionId),
    session: serializeSession(session),
    orders: orders.map((order) => serializeOrder(order)),
    totalCents,
    payment: serializePayment(payment),
  };
};

// Every line on the bill in the order it was ordered, leaving out the lines
// of cancelled tickets. Lines from before categories had a VAT rate take
// their station's usual rate, as the category migration did (ADR-0004).
export const getBillLines = async (restaurantId, sessionId) => {
  const orders = await Order.findOnBill(restaurantId, sessionId)
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  return billLinesOf(orders);
};

export const billLinesOf = (orders) =>
  orders.flatMap((order) =>
    linesOnActiveTickets(order.items, ticketsOf(order)).map((line) => ({
      orderedAt: order.createdAt,
      productId: String(line.productId),
      title: line.title,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      lineTotalCents: line.lineTotalCents,
      vatRate: line.vatRate || defaultVatRate(stationOf(line)),
    }))
  );

// Orders as the order history shows them: each with what its bill is for.
const withBillLabels = async (restaurantId, orders) => {
  const sessions = await findLabelSessions(restaurantId, orders.map((order) => order.sessionId));
  return orders.map((order) => ({ ...serializeOrder(order), ...billLabelOf(sessions.get(String(order.sessionId))) }));
};

export const getOrder = async (restaurantId, orderId) => {
  const order = await Order.findOne({ _id: orderId, restaurantId, ...NOT_HELD });
  if (!order) throw new AppError("NOT_FOUND", "Not found", 404);
  return (await withBillLabels(restaurantId, [order]))[0];
};

export const listOrders = async (restaurantId, { skip, limit }) => {
  const filter = { restaurantId, ...NOT_HELD };
  const [orders, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Order.countDocuments(filter),
  ]);
  return { orders: await withBillLabels(restaurantId, orders), total };
};

export const anonymizeUser = async (userId) => {
  await Order.updateMany({ userId }, { $set: { userId: null } }).setOptions({ skipTenant: true });
};

export const executeOrderCommand = async (ctx, command) => {
  switch (command.type) {
    case "order.create":
      return createOrder(ctx, command.payload);
    case "order.update":
      return updateOrder(ctx, command.payload);
    case "order.cancel":
      return cancelOrder(ctx, command.payload);
    case "order.status":
      return changeStatus(ctx, command.payload);
    default:
      throw new AppError("VALIDATION", "Unknown message type");
  }
};
