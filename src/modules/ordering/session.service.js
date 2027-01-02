import mongoose from "mongoose";
import Table from "../tables/table.model.js";
import Restaurant from "../restaurants/restaurant.model.js";
import { assertOpenForGuests } from "../restaurants/openingGuard.js";
import { tableNumberOf } from "../tables/tableNumbers.js";
import Order from "./order.model.js";
import TableSession, { newSessionCode, SESSION_KIND } from "./session.model.js";
import Payment from "../payments/payment.model.js";
import { AppError, duplicateKeyOn } from "../../shared/errors.js";
import { captureException, logger } from "../../shared/logger.js";
import { publish } from "../../realtime/events.js";
import { serializeBoardSession, serializeOrder, serializeSession } from "./serialize.js";
import { cancelHeldOrder, hasUnfinishedTickets, isPickup, NOT_HIDDEN_FROM_STAFF } from "./pickup.service.js";
import { endPaymentInProgress } from "../payments/unfreeze.js";
import { reconcileBillPayment } from "../payments/reconcile.js";

// A session being paid online is still the table's visit: guests coming back
// from Stripe, or scanning meanwhile, join it rather than open a second one.
export const LIVE_STATUSES = ["open", "paying"];

// Writes the restaurant, so a table opening while tables are switched off
// (restaurants/settings.js) conflicts with it, and one of the two retries.
const claimTableOpening = async (restaurantId, mongoSession) => {
  const claimed = await Restaurant.updateOne(
    { _id: restaurantId, tablesEnabled: { $ne: false } },
    { $inc: { tableOpenings: 1 } },
    { timestamps: false }
  ).session(mongoSession);
  if (claimed.matchedCount === 0) {
    throw new AppError("TABLES_DISABLED", "This restaurant does not take orders at tables");
  }
};

// Runs inside the caller's transaction. A guest (`byGuest`) opens no table
// outside Opening Hours, but joins one that is open.
export const openOrJoinSession = async (restaurantId, tableId, mongoSession, { byGuest = false } = {}) => {
  const existing = await TableSession.findOne({
    restaurantId,
    tableId,
    status: { $in: LIVE_STATUSES },
  }).session(mongoSession);
  if (existing) return { session: existing, opened: false, tableNumber: null };

  const table = await Table.findOne({ _id: tableId, restaurantId }).session(mongoSession);
  if (!table) throw new AppError("NOT_FOUND", "Not found", 404);
  await claimTableOpening(restaurantId, mongoSession);
  if (byGuest) await assertOpenForGuests(restaurantId, mongoSession);

  const [created] = await TableSession.create(
    [
      {
        restaurantId,
        tableId,
        status: "open",
        openedAt: new Date(),
        code: newSessionCode(),
      },
    ],
    { session: mongoSession }
  );

  await Table.updateOne({ _id: tableId, restaurantId }, { $set: { status: "occupied" } }).session(mongoSession);
  return { session: created, opened: true, tableNumber: table.tableNumber };
};

// Staff screens learn that a table is seated from this event. A guest's scan
// opens the table before anything is ordered, so without it a screen loaded
// earlier shows the table free until it reloads.
export const announceSessionOpened = (restaurantId, session, { tableNumber = null, heldOrder = null } = {}) => {
  publish({
    restaurantId,
    audience: "staff",
    message: {
      type: "event",
      event: "session.opened",
      data: { session: serializeBoardSession(session, { tableNumber, heldOrder }) },
    },
  });
};

export const openOrJoinSessionSafe = async (restaurantId, tableId) =>
  (await openOrJoinSessionWithRetry(restaurantId, tableId)).session;

// Returns { session, opened } so the caller knows whether this request opened
// the session (first guest) or joined one that was already open.
export const openOrJoinSessionWithRetry = async (restaurantId, tableId, options) => {
  const mongoSession = await mongoose.startSession();
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await mongoSession.withTransaction(() => openOrJoinSession(restaurantId, tableId, mongoSession, options));
      } catch (error) {
        if (duplicateKeyOn(error) && attempt < 2) continue;
        throw error;
      }
    }
    throw new AppError("INTERNAL", "Could not open session");
  } finally {
    await mongoSession.endSession();
  }
};

export const findSession = async (restaurantId, sessionId, mongoSession) => {
  const query = TableSession.findOne({ _id: sessionId, restaurantId });
  if (mongoSession) query.session(mongoSession);
  const session = await query;
  if (!session) throw new AppError("NOT_FOUND", "Not found", 404);
  return session;
};

// For a guest's order or cancel: a frozen bill takes neither.
export const assertOpenSession = async (restaurantId, sessionId) => {
  const session = await assertLiveSession(restaurantId, sessionId);
  if (session.status === "paying") {
    throw new AppError("BILL_FROZEN", "A guest is paying this bill online; wait until the payment is done");
  }
  return session;
};

// For a guest's socket: it stays in the session's room while the bill is
// frozen, so it hears how the online payment ends.
export const assertLiveSession = async (restaurantId, sessionId) => {
  const session = await findSession(restaurantId, sessionId);
  if (!LIVE_STATUSES.includes(session.status)) {
    throw new AppError("SESSION_CLOSED", "Session is closed");
  }
  return session;
};

const tableIdOf = (session) => (session.tableId ? String(session.tableId) : null);

// For a guest calling the waiter: a live session and the number staff see on its table.
export const findCallingTable = async (restaurantId, sessionId) => {
  const session = await assertLiveSession(restaurantId, sessionId);
  const tableNumber = await tableNumberOf(restaurantId, session.tableId);
  return { sessionId: String(session._id), tableId: tableIdOf(session), tableNumber };
};

// Writes the session document so that transactions changing one bill (a
// payment, a cancel, a close) conflict with each other and retry.
export const touchSession = async (restaurantId, sessionId, mongoSession) => {
  await TableSession.updateOne(
    { _id: sessionId, restaurantId },
    { $set: { updatedAt: new Date() } },
    { timestamps: false }
  ).session(mongoSession);
};

export const announceSessionClosed = (restaurantId, session) => {
  publish({
    restaurantId,
    sessionId: session._id,
    message: {
      type: "event",
      event: "session.closed",
      data: { sessionId: String(session._id), tableId: tableIdOf(session) },
    },
  });
};

const canCloseUnpaid = (actor) =>
  actor?.type === "employee" && ["owner", "admin"].includes(actor.position);

const unpaidTotalCents = async (restaurantId, sessionId, mongoSession) => {
  const paid = await Payment.exists({ restaurantId, sessionId }).session(mongoSession);
  if (paid) return 0;
  const orders = await Order.findOnBill(restaurantId, sessionId)
    .select("totalCents")
    .session(mongoSession)
    .lean();
  return orders.reduce((sum, order) => sum + order.totalCents, 0);
};

// Staff win over an online or card reader payment: a frozen bill is unfrozen before its
// table closes, even when Stripe cannot be reached. A close that would fail
// as unpaid fails first, so the guest's payment runs on.
const unfreezeToClose = async (ctx, sessionId, unpaidReason) => {
  const session = await TableSession.findOne({ _id: sessionId, restaurantId: ctx.restaurantId })
    .select("status")
    .lean();
  if (session?.status !== "paying") return;
  // The guest may have paid on Stripe (online or on the reader) without the webhook arriving: record it
  // first, so a paid table closes instead of reading as unpaid.
  try {
    if (await reconcileBillPayment(ctx.restaurantId, sessionId)) return;
  } catch (error) {
    logger.error({ restaurantId: String(ctx.restaurantId), sessionId: String(sessionId), err: error }, "checking the payment with Stripe failed");
    captureException(error);
  }
  if (unpaidReason === undefined && (await unpaidTotalCents(ctx.restaurantId, sessionId, null)) > 0) {
    throw new AppError("BILL_UNPAID", "The bill is not paid yet");
  }
  await endPaymentInProgress(ctx, sessionId);
};

// A bill above 0 closes once it is paid; an owner or admin can close it unpaid
// by giving a reason, which is kept on the session. A paid Pickup closes by
// itself when it is handed over (closeFinishedPickup); before that nobody can,
// or its guest's food would be gone from every screen.
export const closeSession = async (ctx, sessionId, { unpaidReason } = {}) => {
  if (unpaidReason !== undefined && !canCloseUnpaid(ctx.actor)) {
    throw new AppError("FORBIDDEN", "Only an owner or admin can close an unpaid bill", 403);
  }
  await unfreezeToClose(ctx, sessionId, unpaidReason);
  const mongoSession = await mongoose.startSession();
  try {
    let closed;
    let didClose = false;
    await mongoSession.withTransaction(async () => {
      const session = await TableSession.findOne({
        _id: sessionId,
        restaurantId: ctx.restaurantId,
      }).session(mongoSession);
      if (!session) throw new AppError("NOT_FOUND", "Not found", 404);
      if (session.status === "closed") {
        closed = session;
        return;
      }
      if ((await unpaidTotalCents(ctx.restaurantId, session._id, mongoSession)) > 0) {
        if (unpaidReason === undefined) {
          throw new AppError("BILL_UNPAID", "The bill is not paid yet");
        }
        session.unpaidCloseReason = unpaidReason;
        session.unpaidClosedBy = ctx.actor.id;
        // Closing an unpaid Pickup discards it.
        if (isPickup(session)) {
          await cancelHeldOrder({ restaurantId: ctx.restaurantId, sessionId: session._id, actor: ctx.actor, mongoSession });
        }
      } else if (
        isPickup(session) &&
        (await hasUnfinishedTickets({ restaurantId: ctx.restaurantId, sessionId: session._id, mongoSession }))
      ) {
        throw new AppError("PICKUP_IN_PROGRESS", "This pickup is paid but not handed over yet; hand it over or refund it");
      }
      session.status = "closed";
      session.closedAt = new Date();
      await session.save({ session: mongoSession });
      if (session.tableId) {
        await Table.updateOne(
          { _id: session.tableId, restaurantId: ctx.restaurantId },
          { $set: { status: "vacant" } }
        ).session(mongoSession);
      }
      closed = session;
      didClose = true;
    });
    if (didClose) announceSessionClosed(ctx.restaurantId, closed);
    return closed;
  } finally {
    await mongoSession.endSession();
  }
};

// The open session is the source of truth for "occupied"; the stored status
// can be stale (set by older code, or a close that never reached the table).
export const tableStatus = (table, openTableIds) => {
  if (openTableIds.has(String(table._id))) return "occupied";
  return table.status === "reserved" ? "reserved" : "vacant";
};

export const RECENTLY_CLOSED_MS = 12 * 60 * 60 * 1000;

const billTotals = async (restaurantId, sessionIds) => {
  if (sessionIds.length === 0) return new Map();
  const rows = await Order.aggregate([
    {
      $match: {
        restaurantId: new mongoose.Types.ObjectId(String(restaurantId)),
        sessionId: { $in: sessionIds },
        status: { $ne: "cancelled" },
      },
    },
    { $group: { _id: "$sessionId", totalCents: { $sum: "$totalCents" } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.totalCents]));
};

// Of each kind, so a busy counter does not push the tables off, or the other
// way round.
const RECENTLY_CLOSED_LIMIT = 50;

const findRecentlyClosed = async (restaurantId) => {
  const newest = (kind) =>
    TableSession.find({
      restaurantId,
      status: "closed",
      closedAt: { $gte: new Date(Date.now() - RECENTLY_CLOSED_MS) },
      ...kind,
    })
      .sort({ closedAt: -1 })
      .limit(RECENTLY_CLOSED_LIMIT)
      .lean();
  const closed = await Promise.all([
    // Also the sessions from before Pickups, which have no kind.
    newest({ kind: { $ne: SESSION_KIND.PICKUP } }),
    // A Pickup without a number was never paid: it was discarded.
    newest({ kind: SESSION_KIND.PICKUP, "pickup.number": { $exists: true } }),
  ]);
  return closed.flat().sort((a, b) => b.closedAt - a.closedAt);
};

export const getBoard = async (restaurantId) => {
  const [sessions, closed] = await Promise.all([
    TableSession.find({ restaurantId, status: { $in: LIVE_STATUSES }, ...NOT_HIDDEN_FROM_STAFF }).lean(),
    findRecentlyClosed(restaurantId),
  ]);
  const sessionIds = sessions.map((session) => session._id);
  const [orders, payments, tables, closedTotals] = await Promise.all([
    Order.find({
      restaurantId,
      sessionId: { $in: sessionIds },
      status: { $ne: "cancelled" },
    }).lean(),
    // One query for every open session's payment, so a reloaded board knows
    // which tables have paid.
    Payment.find({ restaurantId, sessionId: { $in: sessionIds } }).lean(),
    // Every table: the floor plan shows free tables too, not only seated ones.
    Table.find({ restaurantId })
      .select("tableNumber capacity status qrCode")
      .lean(),
    billTotals(restaurantId, closed.map((session) => session._id)),
  ]);
  const tableById = new Map(tables.map((table) => [String(table._id), table]));
  const boardTableNumber = (session) => tableById.get(String(session.tableId))?.tableNumber ?? null;
  const openTableIds = new Set(sessions.map((session) => String(session.tableId)));
  const heldBySession = new Map(orders.filter((order) => order.held).map((order) => [String(order.sessionId), order]));
  const paymentBySession = new Map(payments.map((payment) => [String(payment.sessionId), payment]));
  return {
    sessions: sessions.map((session) =>
      serializeBoardSession(session, {
        tableNumber: boardTableNumber(session),
        payment: paymentBySession.get(String(session._id)),
        heldOrder: heldBySession.get(String(session._id)),
      })
    ),
    // Closed sessions keep their orders; fetch them with GET /sessions/:id/bill.
    recentlyClosed: closed.map((session) => ({
      ...serializeSession(session, boardTableNumber(session)),
      totalCents: closedTotals.get(String(session._id)) || 0,
    })),
    // A held order is no station's work yet; its Pickup shows it.
    orders: orders.filter((order) => !order.held).map((order) => serializeOrder(order)),
    tables: tables.map((table) => ({
      _id: String(table._id),
      tableNumber: table.tableNumber,
      capacity: table.capacity,
      status: tableStatus(table, openTableIds),
      qrCode: table.qrCode,
    })),
  };
};
