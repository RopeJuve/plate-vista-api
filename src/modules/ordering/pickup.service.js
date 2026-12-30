// A Pickup (GLOSSARY.md): a session without a table, whose one Order is held
// until its bill is paid. Everything that opens, releases, discards or closes
// one is here, so that counter and online Pickups and every payment method
// share it (payments/payment.service.js releases, session.service.js closes one
// by hand, order.service.js does the rest).
import { customAlphabet } from "nanoid";
import Order, { NOT_HELD } from "./order.model.js";
import PickupCounter from "./pickupCounter.model.js";
import TableSession, { PICKUP_CHANNEL, SESSION_KIND } from "./session.model.js";
import { serializeBoardSession, serializeOrder } from "./serialize.js";
import { buildTickets, ticketFields, ticketsOf } from "./tickets.js";
import { canTakePickups, pickupUnavailable } from "./pickupReadiness.js";
import { stock } from "./stock.js";
import Payment from "../payments/payment.model.js";
import Restaurant from "../restaurants/restaurant.model.js";
import { publish } from "../../realtime/events.js";
import { AppError, isDuplicateKey } from "../../shared/errors.js";
import { captureException, logger } from "../../shared/logger.js";

const DAY_STARTS_AT_HOUR = 4;

// The session needs a code; nobody joins a Pickup, so it is never shown.
const newCode = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 4);

export const isPickup = (session) => session?.kind === SESSION_KIND.PICKUP;

// An online Pickup that was never paid does not exist for staff (ADR-0011):
// it is on no screen and in no event, and its ids find nothing. A Pickup has a
// number once it is paid. The filter is the same for a query of sessions.
export const isHiddenFromStaff = (session) =>
  isPickup(session) && session.pickup?.channel === PICKUP_CHANNEL.ONLINE && session.pickup.number == null;
export const NOT_HIDDEN_FROM_STAFF = Object.freeze({
  $nor: [{ kind: SESSION_KIND.PICKUP, "pickup.channel": PICKUP_CHANNEL.ONLINE, "pickup.number": { $exists: false } }],
});

export const isSessionHidden = async (restaurantId, sessionId, mongoSession = null) => {
  const session = await TableSession.findOne({ _id: sessionId, restaurantId })
    .select("kind pickup.channel pickup.number")
    .session(mongoSession)
    .lean();
  return isHiddenFromStaff(session);
};

export const assertNotHidden = async (restaurantId, sessionId, mongoSession = null) => {
  if (await isSessionHidden(restaurantId, sessionId, mongoSession)) throw new AppError("NOT_FOUND", "Not found", 404);
};

// Runs inside the caller's transaction, which saves the held Order with it.
// An online Pickup also has its `token` and starts frozen for `attempt`, the
// online payment it waits for.
export const openPickup = async ({ restaurantId, channel, guestName, token, attempt, mongoSession }) => {
  const restaurant = await Restaurant.findById(restaurantId).select("pickupEnabled").session(mongoSession).lean();
  if (!restaurant?.pickupEnabled) {
    throw new AppError("PICKUP_DISABLED", "This restaurant does not take pickup orders");
  }
  if (!(await canTakePickups())) throw pickupUnavailable();
  const [session] = await TableSession.create(
    [
      {
        restaurantId,
        kind: SESSION_KIND.PICKUP,
        code: newCode(),
        pickup: { channel, ...(guestName ? { guestName } : {}), ...(token ? { token } : {}) },
        ...(attempt ? { status: "paying", paymentInProgress: attempt } : {}),
      },
    ],
    { session: mongoSession }
  );
  return session;
};

// Saves a Pickup's Order as held, in the transaction that opened its session.
// It counts as sold and is signed once it is paid (releaseHeldOrder).
export const saveHeldOrder = async ({ restaurantId, sessionId, clientOrderId, priced, mongoSession }) => {
  const [order] = await Order.create(
    [
      {
        restaurantId,
        sessionId,
        clientOrderId,
        items: priced.items,
        tickets: buildTickets(priced.items),
        totalCents: priced.totalCents,
        held: true,
        statusHistory: [{ status: "pending", at: new Date() }],
      },
    ],
    { session: mongoSession }
  );
  return order;
};

// The calendar day a business day started on where the restaurant is, as
// "2026-12-30". Read from the wall clock rather than by going back four
// hours, which would be off by one on the days the clocks change.
export const businessDayOf = (date, timeZone) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, Number(value)])
  );
  const daysBack = parts.hour < DAY_STARTS_AT_HOUR ? 1 : 0;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day - daysBack)).toISOString().slice(0, 10);
};

const nextPickupNumber = async (restaurantId) => {
  const restaurant = await Restaurant.findById(restaurantId).select("settings.timezone").lean();
  const businessDay = businessDayOf(new Date(), restaurant?.settings?.timezone || "Europe/Berlin");
  const count = () =>
    PickupCounter.findOneAndUpdate(
      { _id: `${restaurantId}:${businessDay}`, restaurantId },
      { $inc: { last: 1 } },
      { new: true, upsert: true }
    );
  // Two first payments of the day may both try to create the counter; the one
  // that comes second finds it when it asks again.
  const counter = await count().catch((error) => {
    if (!isDuplicateKey(error)) throw error;
    return count();
  });
  return { number: counter.last, businessDay };
};

// Draws a Pickup Number the first time it is asked and then keeps to it, so a
// transaction that runs again uses the same one. Drawn outside the
// transaction: payments at the same moment then never wait for each other's
// counter, and a payment that fails only leaves a gap.
export const pickupNumberDraw = (restaurantId) => {
  let drawn;
  return () => (drawn ??= nextPickupNumber(restaurantId));
};

// Releases a paid Pickup's held Order, in the transaction that records its
// Payment: it gets its number, counts as sold and waits for its signature.
// Only a held Order is released, so it happens once. Returns
// { session, order } for announceRelease, or null for a table's bill.
export const releaseHeldOrder = async ({ restaurantId, sessionId, drawNumber, mongoSession }) => {
  const isAPickup = await TableSession.exists({
    _id: sessionId,
    restaurantId,
    kind: SESSION_KIND.PICKUP,
  }).session(mongoSession);
  if (!isAPickup) return null;
  const order = await Order.findOneAndUpdate(
    { restaurantId, sessionId, held: true, status: { $ne: "cancelled" } },
    // A Payment needs an active TSE, so the order is always signed too.
    { $set: { held: false, tse: { status: "PENDING", retryCount: 0 } }, $inc: { rev: 1 } },
    { new: true, session: mongoSession }
  );
  if (!order) throw new Error(`Pickup ${sessionId} has no held order to release`);
  await stock.adjust(
    order.items.map((item) => ({ productId: item.productId, delta: item.quantity })),
    restaurantId,
    mongoSession
  );
  const { number, businessDay } = await drawNumber();
  const session = await TableSession.findOneAndUpdate(
    { _id: sessionId, restaurantId },
    { $set: { "pickup.number": number, "pickup.businessDay": businessDay } },
    { new: true, session: mongoSession }
  );
  return { session, order };
};

// Staff screens keep a Pickup as this event last showed it.
export const publishPickupUpdated = (restaurantId, session, { heldOrder = null, payment = null } = {}) => {
  publish({
    restaurantId,
    audience: "staff",
    message: {
      type: "event",
      event: "pickup.updated",
      data: { session: serializeBoardSession(session, { heldOrder, payment }) },
    },
  });
};

// After the release committed: staff learn the number, then the stations get
// their tickets. Never throws, so it cannot fail the payment.
export const announceRelease = (restaurantId, { session, order }, payment) => {
  try {
    publishPickupUpdated(restaurantId, session, { payment });
    publish({
      restaurantId,
      sessionId: String(session._id),
      message: { type: "event", event: "order.created", data: { order: serializeOrder(order) } },
    });
  } catch (error) {
    logger.error({ restaurantId: String(restaurantId), orderId: String(order._id), err: error }, "announcing the released order failed");
    captureException(error);
  }
};

const closeNow = (restaurantId, sessionId, mongoSession) =>
  TableSession.findOneAndUpdate(
    { _id: sessionId, restaurantId, kind: SESSION_KIND.PICKUP, status: { $ne: "closed" } },
    { $set: { status: "closed", closedAt: new Date() } },
    { new: true, session: mongoSession }
  );

// Cancels the held Order of an unpaid Pickup, if it has one. It stays held,
// so nothing that leaves held orders out ever shows it.
export const cancelHeldOrder = async ({ restaurantId, sessionId, actor, mongoSession }) => {
  const order = await Order.findOne({ restaurantId, sessionId, held: true, status: { $ne: "cancelled" } }).session(mongoSession);
  if (!order) return null;
  const tickets = ticketsOf(order).map((ticket) => ({ ...ticket, status: "cancelled" }));
  const byEmployeeId = actor?.type === "employee" ? actor.id : undefined;
  return Order.findOneAndUpdate(
    { _id: order._id, restaurantId, rev: order.rev },
    {
      $set: { ...ticketFields(order, tickets), ...(byEmployeeId ? { cancelledBy: byEmployeeId } : {}) },
      $push: { statusHistory: { status: "cancelled", at: new Date(), byEmployeeId } },
      $inc: { rev: 1 },
    },
    { new: true, session: mongoSession }
  );
};

// Ends an unpaid Pickup in the caller's transaction, which has to have checked
// that the bill is neither paid nor frozen, and written the session so that a
// payment at the same moment conflicts. Returns { order, session }.
export const discardPickup = async ({ restaurantId, sessionId, actor, mongoSession }) => ({
  order: await cancelHeldOrder({ restaurantId, sessionId, actor, mongoSession }),
  session: await closeNow(restaurantId, sessionId, mongoSession),
});

// Whether a paid Pickup still has a ticket that is neither served nor cancelled.
export const hasUnfinishedTickets = async ({ restaurantId, sessionId, mongoSession }) =>
  Boolean(
    await Order.exists({
      restaurantId,
      sessionId,
      status: { $nin: ["served", "cancelled"] },
      ...NOT_HELD,
    }).session(mongoSession)
  );

// Closes a paid Pickup once every ticket that is not cancelled is served, in
// the transaction that moved or cancelled its last one. Returns the closed
// session, or null when it stays open (or is a table's).
export const closeFinishedPickup = async ({ restaurantId, sessionId, mongoSession }) => {
  const paid = await Payment.exists({ restaurantId, sessionId }).session(mongoSession);
  if (!paid) return null;
  if (await hasUnfinishedTickets({ restaurantId, sessionId, mongoSession })) return null;
  return closeNow(restaurantId, sessionId, mongoSession);
};
