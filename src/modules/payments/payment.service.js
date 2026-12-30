import mongoose from "mongoose";
import Payment, { PAYMENT_METHOD } from "./payment.model.js";
import TableSession, { PAYMENT_IN_PROGRESS_KIND } from "../ordering/session.model.js";
import Restaurant from "../restaurants/restaurant.model.js";
import { serializePayment } from "./serialize.js";
import { recordPaymentSchema } from "./payment.schemas.js";
import { requestSigning } from "./signing.js";
import { publishBillPaid } from "./events.js";
import { endPaymentInProgress } from "./unfreeze.js";
import { isCardReaderAttempt, reopenFrozenBill } from "./billFreeze.js";
import { isTseActive } from "../tse/tse.service.js";
import { billLinesOf, getSessionBill } from "../ordering/order.service.js";
import { findSession, touchSession } from "../ordering/session.service.js";
import { announceRelease, isPickup, pickupNumberDraw, releaseHeldOrder } from "../ordering/pickup.service.js";
import { forgetPickupReadiness } from "../ordering/pickupReadiness.js";
import { AppError, duplicateKeyOn, isDuplicateKey } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { captureException, logger } from "../../shared/logger.js";
import { captureCardReaderPayment } from "../payouts/stripe.js";

const findReplay = async (restaurantId, sessionId, clientPaymentId, mongoSession) => {
  const query = Payment.findOne({ restaurantId, clientPaymentId });
  if (mongoSession) query.session(mongoSession);
  const payment = await query;
  if (payment && String(payment.sessionId) !== String(sessionId)) {
    throw new AppError("VALIDATION", "clientPaymentId was used for another bill", 400, {
      fields: { clientPaymentId: "already used for another bill" },
    });
  }
  return payment;
};

const assertTseActive = async (restaurantId, mongoSession) => {
  const restaurant = await Restaurant.findById(restaurantId)
    .select("tse.setupStep")
    .session(mongoSession)
    .lean();
  if (!isTseActive(restaurant)) {
    throw new AppError("TSE_NOT_ACTIVE", "Activate the TSE before taking payments");
  }
};

// The payment stands either way; the signing sweep picks up what is missed (ADR-0005).
const askToSign = async (ctx, target) => {
  try {
    await requestSigning(target);
  } catch (error) {
    logger.error({ restaurantId: ctx.restaurantId, kind: target.kind, id: String(target.id), err: error }, "signing request failed");
    captureException(error);
  }
};

const PICKUP_NUMBER_ATTEMPTS = 3;

// The bill could not be written because of an index that is not about paying it
// twice, so it is not paid, and whoever took the money must hear that it is
// not recorded: Stripe then tells again. The one known case is the index from
// before Pickups (pickupReadiness.js).
const notRecorded = (ctx, sessionId, clientPaymentId, error) => {
  if (duplicateKeyOn(error) === "tableId") forgetPickupReadiness();
  logger.error(
    { restaurantId: String(ctx.restaurantId), sessionId: String(sessionId), clientPaymentId, err: error },
    "PAYMENT NOT RECORDED: a unique index refused it though the bill is not paid; if it names tableId, run npm run migrate:session-table-index"
  );
  captureException(error);
  return new AppError("INTERNAL", "The payment could not be recorded; the bill is still unpaid");
};

// The one path every Payment takes, whoever records it: in a transaction it
// checks the bill, lets `settle` check what this kind of payment needs and
// name the amount, and writes the Payment. A Pickup's held order is released
// in the same transaction, whatever the payment method. Then it publishes the
// released order and `bill.paid`, and asks the TSE to sign both (ADR-0003,
// ADR-0005). Returns { payment, released, replayed };
// a replay is the payment an earlier call with the same clientPaymentId
// recorded.
const payBill = async (ctx, sessionId, { method, clientPaymentId, settle }, attempt = 1) => {
  const earlier = await findReplay(ctx.restaurantId, sessionId, clientPaymentId);
  if (earlier) return { payment: earlier, replayed: true };

  let result;
  const drawNumber = pickupNumberDraw(ctx.restaurantId);
  const mongoSession = await mongoose.startSession();
  try {
    result = await mongoSession.withTransaction(async () => {
      const replay = await findReplay(ctx.restaurantId, sessionId, clientPaymentId, mongoSession);
      if (replay) return { payment: replay, replayed: true };
      await assertTseActive(ctx.restaurantId, mongoSession);
      // Read in the transaction: a new order or cancel that commits first
      // makes this one conflict on the session document and re-read the bill.
      const bill = await getSessionBill(ctx, sessionId, mongoSession);
      if (bill.payment) throw new AppError("BILL_PAID", "This bill is paid");
      // settle writes the session document, so changes to the bill conflict.
      const amountCents = await settle(bill, mongoSession);
      const [payment] = await Payment.create(
        [
          {
            restaurantId: ctx.restaurantId,
            sessionId,
            tableId: bill.session.tableId,
            method,
            amountCents,
            paidAt: new Date(),
            paidBy: ctx.actor?.type === "employee" ? ctx.actor.id : undefined,
            clientPaymentId,
            ...(isPickup(bill.session) ? { lines: billLinesOf(bill.orders) } : {}),
            tse: { status: "PENDING" },
          },
        ],
        { session: mongoSession }
      );
      const released = await releaseHeldOrder({ restaurantId: ctx.restaurantId, sessionId, drawNumber, mongoSession });
      return { payment, released, replayed: false };
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    // The number was given out before: nothing was recorded, so draw the next.
    if (duplicateKeyOn(error) === "pickupNumber") {
      if (attempt >= PICKUP_NUMBER_ATTEMPTS) throw error;
      return payBill(ctx, sessionId, { method, clientPaymentId, settle }, attempt + 1);
    }
    // Another request paid this bill first: the same payment, or a different one.
    const replay = await findReplay(ctx.restaurantId, sessionId, clientPaymentId);
    if (replay) return { payment: replay, replayed: true };
    if (await Payment.exists({ restaurantId: ctx.restaurantId, sessionId })) throw new AppError("BILL_PAID", "This bill is paid");
    throw notRecorded(ctx, sessionId, clientPaymentId, error);
  } finally {
    await mongoSession.endSession();
  }

  if (!result.replayed) {
    if (result.released) announceRelease(ctx.restaurantId, result.released, result.payment);
    publishBillPaid(result.payment);
    if (result.released) await askToSign(ctx, { kind: "ORDER", id: result.released.order._id });
    await askToSign(ctx, { kind: "PAYMENT", id: result.payment._id });
  }
  return result;
};

// Records that staff took the bill's money in cash or at the card terminal.
// Staff win over an online or card reader payment: a frozen bill is unfrozen
// first, even when Stripe cannot be reached. Returns { payment, replayed }; a
// replay is the payment an earlier request with the same clientPaymentId
// recorded.
export const recordPayment = async (ctx, sessionId, input) => {
  await findSession(ctx.restaurantId, sessionId);
  const payload = parseOrThrow(recordPaymentSchema, input);
  await endPaymentInProgress(ctx, sessionId);
  const { payment, released, replayed } = await payBill(ctx, sessionId, {
    method: payload.method,
    clientPaymentId: payload.clientPaymentId,
    settle: async (bill, mongoSession) => {
      if (isPickup(bill.session) && bill.session.status === "closed") {
        throw new AppError("SESSION_CLOSED", "This pickup was discarded");
      }
      if (bill.totalCents === 0) {
        throw new AppError("BILL_EMPTY", "The bill is empty; close the table instead");
      }
      if (bill.totalCents !== payload.expectedTotalCents) {
        throw new AppError("BILL_CHANGED", "The bill changed; check the new total", undefined, {
          totalCents: bill.totalCents,
        });
      }
      await touchSession(ctx.restaurantId, sessionId, mongoSession);
      return bill.totalCents;
    },
  });
  // Only a Pickup's payment has no table.
  const { pickup } = payment.tableId ? {} : (released?.session ?? (await findSession(ctx.restaurantId, sessionId)));
  return { payment: { ...serializePayment(payment), ...(pickup ? { pickupNumber: pickup.number } : {}) }, replayed };
};

// Why an online payment that completed cannot become the bill's Payment
// (a Late Payment, GLOSSARY.md); the reasons are OnlinePaymentRefund's.
const latePayment = (reason) =>
  new AppError("LATE_PAYMENT", "The online payment came too late for this bill", 409, { reason });

// Records the guest's online payment once Stripe says the Checkout Session
// is paid. Only the Checkout Session the bill is frozen for pays it: the
// Payment's amount is the frozen bill's, the Checkout Session id is its
// clientPaymentId, so a repeated event replays, and the session is open
// again. Anything else throws LATE_PAYMENT with the reason.
export const recordOnlinePayment = async (ctx, sessionId, checkoutSessionId) => {
  try {
    return await payBill(ctx, sessionId, {
      method: PAYMENT_METHOD.ONLINE,
      clientPaymentId: checkoutSessionId,
      settle: async (bill, mongoSession) => {
        const session = await TableSession.findOne({ _id: sessionId, restaurantId: ctx.restaurantId })
          .select("status paymentInProgress")
          .session(mongoSession)
          .lean();
        if (session.status === "closed") throw latePayment("SESSION_CLOSED");
        const attempt = session.paymentInProgress;
        if (
          session.status !== "paying" ||
          attempt?.kind !== PAYMENT_IN_PROGRESS_KIND.ONLINE ||
          attempt.checkoutSessionId !== checkoutSessionId
        ) {
          throw latePayment("BILL_NOT_FROZEN");
        }
        await reopenFrozenBill({ restaurantId: ctx.restaurantId, sessionId, attemptId: attempt.attemptId, mongoSession });
        return attempt.amountCents;
      },
    });
  } catch (error) {
    if (error?.code === "BILL_PAID") throw latePayment("BILL_ALREADY_PAID");
    throw error;
  }
};

// Records a card reader payment once Stripe says the card was authorized
// (ADR-0008). Only the PaymentIntent the bill is frozen for pays it: it is
// captured right there, while the bill is still frozen, and the Payment's
// amount is the frozen bill's. The PaymentIntent id is its clientPaymentId,
// so a repeated event replays without capturing again; the capture's
// idempotency key covers a transaction that runs twice. Anything else throws
// NOT_FROZEN_FOR_IT and nothing is captured.
export const recordCardReaderPayment = (ctx, sessionId, { paymentIntentId, stripeAccountId }) =>
  payBill(ctx, sessionId, {
    method: PAYMENT_METHOD.CARD_READER,
    clientPaymentId: paymentIntentId,
    settle: async (bill, mongoSession) => {
      const session = await TableSession.findOne({ _id: sessionId, restaurantId: ctx.restaurantId })
        .select("status paymentInProgress")
        .session(mongoSession)
        .lean();
      const attempt = session.paymentInProgress;
      if (!isCardReaderAttempt(session) || attempt.paymentIntentId !== paymentIntentId) {
        throw new AppError("NOT_FROZEN_FOR_IT", "The bill is not frozen for this card reader payment");
      }
      await reopenFrozenBill({ restaurantId: ctx.restaurantId, sessionId, attemptId: attempt.attemptId, mongoSession });
      await captureCardReaderPayment({ stripeAccountId, paymentIntentId });
      return attempt.amountCents;
    },
  });
