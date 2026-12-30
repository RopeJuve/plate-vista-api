// What the guest of an online Pickup sees through its private link (#159).
// The pickup token is the only credential, so it is looked up across
// restaurants, like a receipt's.
import Order from "./order.model.js";
import TableSession from "./session.model.js";
import { ticketsOf } from "./tickets.js";
import { reconcileOnlinePayment } from "../payments/onlinePayment.service.js";
import { latePaymentRefundOf } from "../payments/latePayment.service.js";
import Payment from "../payments/payment.model.js";
import Refund, { REFUND_STATUS } from "../payments/refund.model.js";
import { generatePickupGuestToken } from "../../shared/auth.js";
import { AppError } from "../../shared/errors.js";
import { toIso } from "../../shared/iso.js";
import { captureException, logger } from "../../shared/logger.js";

const PICKUP_TOKEN_PATTERN = /^[0-9a-f]{32}$/;

const notFound = () => new AppError("NOT_FOUND", "Not found", 404);

// The online Pickup of this token, at any restaurant; NOT_FOUND without one.
export const findByToken = async (pickupToken) => {
  if (typeof pickupToken !== "string" || !PICKUP_TOKEN_PATTERN.test(pickupToken)) throw notFound();
  const session = await TableSession.findOne({ "pickup.token": pickupToken }).setOptions({ skipTenant: true }).lean();
  if (!session) throw notFound();
  return session;
};

// A Pickup gets its number in the transaction that records its Payment.
const isPaid = (session) => session.pickup.number != null;

// The guest may be back from Stripe before its webhook. When Stripe cannot be
// asked, the Pickup still waits for its payment and the guest reads again.
const recordIfPaid = async ({ restaurantId, _id }) => {
  try {
    await reconcileOnlinePayment(restaurantId, _id);
  } catch (error) {
    if (error?.code === "STRIPE_NOT_CONFIGURED") return;
    logger.error({ restaurantId: String(restaurantId), sessionId: String(_id), err: error }, "checking the payment with Stripe failed");
    captureException(error);
  }
};

const statusOf = (session, order) => {
  if (isPaid(session)) return order.status;
  return session.status === "paying" ? "awaiting_payment" : "abandoned";
};

// The contract's PickupStatus. Every field is named here: a session and its
// order hold more than the guest may see.
const serializePickupStatus = (session, order, payment, { refunds, latePaymentRefund }) => ({
  status: statusOf(session, order),
  pickupNumber: session.pickup.number ?? null,
  guestName: session.pickup.guestName ?? null,
  items: order.items.map(({ title, quantity, refundedQuantity, unitPriceCents, lineTotalCents, notes, station }) => ({
    title,
    quantity,
    refundedQuantity: refundedQuantity ?? 0,
    unitPriceCents,
    lineTotalCents,
    notes: notes || "",
    station,
  })),
  tickets: ticketsOf(order).map(({ station, status }) => ({ station, status })),
  rev: order.rev,
  totalCents: order.totalCents,
  receiptToken: payment?.receiptToken ?? null,
  refundedCents: refunds.reduce((sum, { amountCents }) => sum + amountCents, 0),
  refunds: refunds.map(({ amountCents, refundedAt, receiptToken }) => ({ amountCents, refundedAt: toIso(refundedAt), receiptToken })),
  closedAt: toIso(session.closedAt),
  latePaymentRefund,
});

export const getPickupStatus = async (pickupToken) => {
  let session = await findByToken(pickupToken);
  if (session.status === "paying") {
    await recordIfPaid(session);
    session = await findByToken(pickupToken);
  }
  const bill = { restaurantId: session.restaurantId, sessionId: session._id };
  const [order, payment, refunds, latePaymentRefund] = await Promise.all([
    Order.findOne(bill).lean(),
    Payment.findOne(bill).select("receiptToken").lean(),
    // Only money that is with the guest, or on its way, counts as refunded.
    Refund.find({ ...bill, status: REFUND_STATUS.DONE })
      .sort({ createdAt: 1, _id: 1 })
      .select("amountCents refundedAt receiptToken")
      .lean(),
    latePaymentRefundOf(session.restaurantId, session._id),
  ]);
  return serializePickupStatus(session, order, payment, { refunds, latePaymentRefund });
};

// A read-only guest token for the Pickup's own session room, so its status
// page hears of changes live. There is nothing left to hear once it is closed.
export const issuePickupGuestToken = async (pickupToken) => {
  const session = await findByToken(pickupToken);
  if (session.status === "closed") throw new AppError("SESSION_CLOSED", "This pickup is over");
  return { token: generatePickupGuestToken({ restaurantId: session.restaurantId, sessionId: session._id }) };
};
