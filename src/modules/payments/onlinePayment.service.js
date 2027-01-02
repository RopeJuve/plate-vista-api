import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import Restaurant from "../restaurants/restaurant.model.js";
import Table from "../tables/table.model.js";
import TableSession, { CHECKOUT_KIND, PAYMENT_IN_PROGRESS_KIND } from "../ordering/session.model.js";
import { getBillLines, getSessionBill } from "../ordering/order.service.js";
import { findSession } from "../ordering/session.service.js";
import { isSessionHidden } from "../ordering/pickup.service.js";
import { canPayBillOnline } from "../payouts/payout.service.js";
import {
  assertOnlinePaymentsConfigured,
  createOnlinePaymentCheckout,
  retrieveOnlinePaymentCheckout,
  retrieveOnlinePaymentDetails,
  stripePublishableKey,
} from "../payouts/stripe.js";
import Payment from "./payment.model.js";
import { mergeReceiptLines } from "./money.js";
import { recordOnlinePayment } from "./payment.service.js";
import { readRunningCheckout, stripeFieldsFor } from "./runningCheckout.js";
import { publishBillFrozen, publishBillUnfrozen } from "./events.js";
import { isRefunded, refundLatePayment } from "./latePayment.service.js";
import { endOnlinePickup } from "./onlinePickupEnd.js";
import { AppError } from "../../shared/errors.js";
import { captureException, logger } from "../../shared/logger.js";
import { STRIPE_ACTOR, stripeAccountOf } from "./stripeContext.js";
import { UNFREEZE_REASON } from "./billFreeze.js";

// Stripe's shortest Checkout Session. Stripe counts it from when it creates
// the Checkout Session, a moment after the bill froze; the margin keeps the
// request above Stripe's minimum.
const EXPIRES_IN_MS = 30 * 60 * 1000;
const EXPIRY_MARGIN_MS = 30 * 1000;

const unavailable = () =>
  new AppError("ONLINE_PAYMENT_UNAVAILABLE", "Online payment is not available for this bill");

// Whole seconds, as Stripe keeps it, so the guest sees Stripe's own expiry.
const expiryFrom = (now) => new Date(Math.ceil((now + EXPIRES_IN_MS + EXPIRY_MARGIN_MS) / 1000) * 1000);

// The platform's cut of an online payment, from STRIPE_APPLICATION_FEE_BPS.
export const applicationFeeCents = (amountCents, bps = Number(process.env.STRIPE_APPLICATION_FEE_BPS) || 0) =>
  Math.round((amountCents * bps) / 10000);

// A new attempt to have a bill of `amountCents` paid online, to freeze it for.
export const newOnlineAttempt = (amountCents, { checkoutKind = CHECKOUT_KIND.HOSTED, now = Date.now() } = {}) => ({
  kind: PAYMENT_IN_PROGRESS_KIND.ONLINE,
  attemptId: randomUUID(),
  checkoutKind,
  amountCents,
  expiresAt: expiryFrom(now),
});

// Whether Stripe would still make a Checkout Session with this attempt's
// expiry: it refuses one that is less than its minimum away.
export const stripeStillTakes = (attempt, now = Date.now()) => attempt.expiresAt.getTime() - now > EXPIRES_IN_MS;

const isRunningOnline = (attempt, now) =>
  attempt?.kind === PAYMENT_IN_PROGRESS_KIND.ONLINE && attempt.expiresAt.getTime() > now;

// Freezes an open bill that may be paid online, or finds the online payment
// someone at the table already started, of whichever kind. Returns
// { attempt, froze, session }.
const freeze = async (ctx, sessionId) => {
  const mongoSession = await mongoose.startSession();
  try {
    return await mongoSession.withTransaction(async () => {
      const now = Date.now();
      const bill = await getSessionBill(ctx, sessionId, mongoSession);
      const session = await TableSession.findOne({ _id: sessionId, restaurantId: ctx.restaurantId })
        .select("status tableId paymentInProgress")
        .session(mongoSession)
        .lean();
      if (session.status === "paying" && isRunningOnline(session.paymentInProgress, now)) {
        return { attempt: session.paymentInProgress, froze: false, session };
      }
      if (!(await canPayBillOnline(ctx.restaurantId, bill))) throw unavailable();
      // Before the bill freezes for a page that could not show its fields.
      if (ctx.checkoutKind === CHECKOUT_KIND.IN_APP) stripePublishableKey();
      const attempt = newOnlineAttempt(bill.totalCents, { checkoutKind: ctx.checkoutKind, now });
      // Writing the session makes an order or cancel racing this freeze
      // conflict, so one of them retries and sees the other.
      const result = await TableSession.updateOne(
        { _id: sessionId, restaurantId: ctx.restaurantId, status: "open" },
        { $set: { status: "paying", paymentInProgress: attempt } }
      ).session(mongoSession);
      if (result.matchedCount === 0) throw unavailable();
      return { attempt, froze: true, session };
    });
  } finally {
    await mongoSession.endSession();
  }
};

// Puts the bill back to open, unless something else has moved it on since.
const unfreeze = (ctx, sessionId, attemptId) =>
  TableSession.updateOne(
    { _id: sessionId, restaurantId: ctx.restaurantId, status: "paying", "paymentInProgress.attemptId": attemptId },
    { $set: { status: "open" }, $unset: { paymentInProgress: 1 } }
  );

// The guest's own page, under the restaurant's: the table's, or the status
// page of an online Pickup.
const guestPathOf = async (restaurantId, session) => {
  if (session.pickup?.token) return `pickup/${session.pickup.token}`;
  const table = await Table.findOne({ _id: session.tableId, restaurantId }).select("qrCode").lean();
  return `t/${table.qrCode}`;
};

const checkoutFor = async (ctx, session, attempt) => {
  const sessionId = session._id;
  const [restaurant, guestPath, billLines] = await Promise.all([
    Restaurant.findById(ctx.restaurantId).select("slug payoutAccount.stripeAccountId").lean(),
    guestPathOf(ctx.restaurantId, session),
    getBillLines(ctx.restaurantId, sessionId),
  ]);
  const lines = mergeReceiptLines(billLines);
  const linesCents = lines.reduce((sum, line) => sum + line.unitPriceCents * line.quantity, 0);
  if (linesCents !== attempt.amountCents) {
    throw new Error(`bill lines add up to ${linesCents}, not the bill's ${attempt.amountCents}`);
  }
  const page = `${process.env.GUEST_APP_URL.replace(/\/+$/, "")}/r/${restaurant.slug}/${guestPath}`;
  return {
    stripeAccountId: restaurant.payoutAccount.stripeAccountId,
    attemptId: attempt.attemptId,
    lines,
    amountCents: attempt.amountCents,
    applicationFeeCents: applicationFeeCents(attempt.amountCents),
    expiresAt: attempt.expiresAt,
    ...(attempt.checkoutKind === CHECKOUT_KIND.IN_APP
      ? { returnUrl: `${page}/checkout` }
      : { successUrl: `${page}?payment=return`, cancelUrl: `${page}?payment=cancelled` }),
    metadata: { restaurantId: String(ctx.restaurantId), sessionId: String(sessionId) },
  };
};

const present = async (ctx, attempt) => ({
  url: attempt.url,
  expiresAt: attempt.expiresAt.toISOString(),
  ...(await stripeFieldsFor(ctx, attempt)),
});

// Has Stripe make the Checkout Session for the attempt `session` (its _id, and
// its tableId or pickup) is frozen for; the same attempt gets the same one
// again. An in-app Checkout's `url` is its own page. A failure is logged and
// throws PAYMENT_PROVIDER_ERROR; an in-app one that the server has no
// publishable key for throws STRIPE_NOT_CONFIGURED, before Stripe is asked.
export const askStripeForCheckout = async (ctx, session, attempt) => {
  if (attempt.checkoutKind === CHECKOUT_KIND.IN_APP) stripePublishableKey();
  try {
    const request = await checkoutFor(ctx, session, attempt);
    const checkout = await createOnlinePaymentCheckout(request);
    return { ...checkout, url: request.returnUrl ?? checkout.url };
  } catch (error) {
    logger.error(
      { restaurantId: String(ctx.restaurantId), sessionId: String(session._id), requestId: ctx.requestId, err: error },
      "starting the online payment failed"
    );
    captureException(error);
    throw new AppError("PAYMENT_PROVIDER_ERROR", "The payment provider could not start the online payment");
  }
};

// Keeps the Checkout Session on the bill. Returns whether the bill is still
// frozen for this attempt; if not, nobody may be sent to it.
export const keepCheckout = async (ctx, sessionId, attempt, { checkoutSessionId, url, clientSecret }) => {
  const result = await TableSession.updateOne(
    { _id: sessionId, restaurantId: ctx.restaurantId, "paymentInProgress.attemptId": attempt.attemptId },
    {
      $set: {
        "paymentInProgress.checkoutSessionId": checkoutSessionId,
        "paymentInProgress.url": url,
        ...(clientSecret ? { "paymentInProgress.clientSecret": clientSecret } : {}),
      },
    }
  );
  return result.matchedCount > 0;
};

// A guest at the table (or staff) starts paying the whole bill online. The
// bill freezes first, then Stripe makes the Checkout Session; anyone pressing
// pay again while it runs gets the same one. `ctx.checkoutKind` is the Checkout
// their app asked for; only the one who freezes the bill decides which it is.
export const startOnlinePayment = async (ctx, sessionId) => {
  await findSession(ctx.restaurantId, sessionId);
  assertOnlinePaymentsConfigured();
  const { attempt, froze, session } = await freeze(ctx, sessionId);
  if (attempt.url) return present(ctx, attempt);

  // Without a url yet, another request froze the bill and is still asking
  // Stripe, or never finished; the same attemptId gets Stripe's one Checkout
  // Session either way.
  let checkout;
  try {
    checkout = await askStripeForCheckout(ctx, session, attempt);
  } catch (error) {
    // Only the request that froze the bill unfreezes it: the other one's
    // request to Stripe may still succeed.
    if (froze) await unfreeze(ctx, sessionId, attempt.attemptId);
    throw error;
  }

  await keepCheckout(ctx, sessionId, attempt, checkout);
  if (froze) {
    publishBillFrozen({
      restaurantId: ctx.restaurantId,
      sessionId,
      expiresAt: attempt.expiresAt,
      kind: "ONLINE",
      totalCents: attempt.amountCents,
    });
  }
  return present(ctx, { ...attempt, ...checkout });
};

// The Checkout a bill is being paid on, for anyone at the table: the contract's
// RunningCheckout.
export const getRunningCheckout = async (ctx, sessionId) =>
  readRunningCheckout(ctx, await findSession(ctx.restaurantId, sessionId));

// The bill a Checkout Session was made for, from the metadata
// startOnlinePayment gave it; null when it names none.
const billOf = (checkout) => {
  const { restaurantId, sessionId } = checkout?.metadata || {};
  if (!mongoose.isValidObjectId(restaurantId) || !mongoose.isValidObjectId(sessionId)) return null;
  return { restaurantId, sessionId };
};

// The bill an event's Checkout Session was made for, only when the event
// comes from that restaurant's own Payout Account: any connected account can
// make a Checkout Session whose metadata names someone else's bill. Null
// otherwise, logged.
const verifiedBillOf = async (event) => {
  const checkout = event.data?.object;
  const bill = billOf(checkout);
  const log = { eventId: event.id, type: event.type, checkoutSessionId: checkout?.id, account: event.account, ...bill };
  if (!bill) {
    logger.warn(log, "Checkout Session names no bill; ignored");
    return null;
  }
  if (!event.account || (await stripeAccountOf(bill.restaurantId)) !== event.account) {
    logger.warn(log, "Checkout Session event from another account than the bill's Payout Account; ignored");
    return null;
  }
  return bill;
};

// Keeps how the guest paid (card, wallet, PayPal, ...) on the Payment for the
// receipt. Best effort: the payment stands without it, and the receipt then
// says only "Online"; a redelivered event tries again.
const keepCardDetails = async (payment, stripeAccountId, log) => {
  if (!payment || payment.card) return;
  try {
    const card = await retrieveOnlinePaymentDetails({
      stripeAccountId,
      checkoutSessionId: payment.clientPaymentId,
    });
    if (!card) return;
    await Payment.updateOne({ _id: payment._id, restaurantId: payment.restaurantId }, { $set: { card } });
  } catch (error) {
    logger.error({ ...log, err: error }, "reading the online payment's details from Stripe failed");
    captureException(error);
  }
};

// A Late Payment is refunded in full and recorded. A failed refund is
// rethrown so the webhook answers 500 and Stripe delivers the event again.
const refundLate = async (event, bill, checkout, reason, log) => {
  logger.warn({ ...log, reason }, "late online payment; refunding");
  try {
    await refundLatePayment({ ...bill, checkout, stripeAccountId: event.account, reason });
  } catch (error) {
    logger.error({ ...log, reason, err: error }, "refunding a late online payment failed");
    captureException(error);
    throw error;
  }
};

// Stripe's `checkout.session.completed`, or for a delayed payment method
// `checkout.session.async_payment_succeeded`: the guest has paid, so the
// webhook, and only the webhook, records the online Payment. A payment that
// cannot pay the bill is a Late Payment and is refunded. A completed one
// still processing (unpaid) waits for the async event.
export const completeOnlinePayment = async (event) => {
  const checkout = event.data?.object;
  if (checkout?.payment_status !== "paid") return;
  const bill = await verifiedBillOf(event);
  if (!bill) return;
  const log = { eventId: event.id, checkoutSessionId: checkout.id, ...bill };
  // Refunded already: a redelivered event changes nothing, except that an
  // online Pickup still waiting for this money is over.
  if (await isRefunded(bill.restaurantId, checkout.id)) {
    await endOnlinePickup({ restaurantId: bill.restaurantId }, bill.sessionId, {
      onlyIf: ({ checkoutSessionId }) => checkoutSessionId === checkout.id,
    });
    return;
  }
  const ctx = { restaurantId: bill.restaurantId, requestId: event.id, actor: STRIPE_ACTOR };
  let recorded;
  try {
    recorded = await recordOnlinePayment(ctx, bill.sessionId, checkout.id);
  } catch (error) {
    if (error?.code === "LATE_PAYMENT") {
      await refundLate(event, bill, checkout, error.details.reason, log);
      return;
    }
    if (error?.code === "NOT_FOUND" || error?.code === "VALIDATION") {
      logger.warn({ ...log, err: error }, "paid Checkout Session for an unknown bill; ignored");
      return;
    }
    throw error;
  }
  await keepCardDetails(recorded?.payment, event.account, log);
};

// Opens the bill frozen for this event's Checkout Session again and
// publishes bill.unfrozen with `reason`; an online Pickup is abandoned instead
// (onlinePickupEnd.js). An old or other Checkout Session changes nothing.
const releaseOnlinePayment = async (event, reason) => {
  const checkout = event.data?.object;
  if (!checkout?.id) return;
  const bill = await verifiedBillOf(event);
  if (!bill) return;
  if (await isSessionHidden(bill.restaurantId, bill.sessionId)) {
    await endOnlinePickup({ restaurantId: bill.restaurantId }, bill.sessionId, {
      onlyIf: ({ checkoutSessionId }) => checkoutSessionId === checkout.id,
      paymentFailed: reason === UNFREEZE_REASON.FAILED,
    });
    return;
  }
  const released = await TableSession.findOneAndUpdate(
    {
      _id: bill.sessionId,
      restaurantId: bill.restaurantId,
      status: "paying",
      "paymentInProgress.kind": PAYMENT_IN_PROGRESS_KIND.ONLINE,
      "paymentInProgress.checkoutSessionId": checkout.id,
    },
    { $set: { status: "open" }, $unset: { paymentInProgress: 1 } }
  );
  if (released) publishBillUnfrozen({ ...bill, reason });
};

// Stripe's `checkout.session.expired`: the guest never paid, so the bill
// frozen for this Checkout Session opens again.
export const expireOnlinePayment = (event) => releaseOnlinePayment(event, UNFREEZE_REASON.EXPIRED);

// Stripe's `checkout.session.async_payment_failed`: a delayed payment the
// guest started (a bank debit) failed after Checkout completed, so the bill
// frozen for it opens again.
export const failOnlinePayment = (event) => releaseOnlinePayment(event, UNFREEZE_REASON.FAILED);

// The bill is frozen for a Checkout Session the guest may have paid while the
// `checkout.session.completed` webhook never arrived (not set up, not
// forwarded to this server, or still on its way). Asks Stripe, and when the
// Checkout Session is paid records it exactly as the webhook would: the
// Checkout Session id is the Payment's clientPaymentId, so the webhook coming
// later replays. Returns true when Stripe says it is paid and it is now
// recorded (or refunded as a Late Payment); false otherwise. Stripe failures
// throw.
export const reconcileOnlinePayment = async (restaurantId, sessionId) => {
  const session = await TableSession.findOne({ _id: sessionId, restaurantId })
    .select("status paymentInProgress.kind paymentInProgress.checkoutSessionId")
    .lean();
  const attempt = session?.paymentInProgress;
  const checkoutSessionId = attempt?.kind === PAYMENT_IN_PROGRESS_KIND.ONLINE ? attempt.checkoutSessionId : undefined;
  if (session?.status !== "paying" || !checkoutSessionId) return false;
  const stripeAccountId = await stripeAccountOf(restaurantId);
  const checkout = await retrieveOnlinePaymentCheckout({ stripeAccountId, checkoutSessionId });
  if (checkout?.status !== "complete" || checkout.payment_status !== "paid") return false;
  logger.warn(
    { restaurantId: String(restaurantId), sessionId: String(sessionId), checkoutSessionId },
    "online payment paid on Stripe but not recorded; recording it without the webhook"
  );
  await completeOnlinePayment({
    id: `reconcile:${checkoutSessionId}`,
    account: stripeAccountId,
    data: { object: checkout },
  });
  return true;
};
