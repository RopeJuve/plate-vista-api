import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { AppError } from "../../shared/errors.js";
import { checkId, requireAuth, requireRole, requireTenant } from "../staff/auth.middleware.js";
import { CHECKOUT_KIND } from "./session.model.js";
import { closeSession } from "./session.service.js";
import { getSessionBill } from "./order.service.js";
import { assertNotHidden } from "./pickup.service.js";
import { recordPayment } from "../payments/payment.service.js";
import { listBillRefunds, refundPickup, retryRefund } from "../payments/refund.service.js";
import { getReceiptTokenForSession } from "../payments/receipt.service.js";
import { receiptTokenLimiter } from "../../shared/rateLimiters.js";
import { closeSessionSchema, startOnlinePaymentSchema } from "../payments/payment.schemas.js";
import { parseOrThrow } from "../../shared/validate.js";
import { canPayBillOnline } from "../payouts/payout.service.js";
import { getRunningCheckout, startOnlinePayment } from "../payments/onlinePayment.service.js";
import { endExpiredOnlinePayment, unfreezeBill } from "../payments/unfreeze.js";
import {
  presentTestCard,
  retryCardReaderPayment,
  startCardReaderPayment,
} from "../payments/cardReaderPayment.service.js";
import { payPanelOf } from "../payments/cardReaderPayPanel.js";
import { cancelCardReaderPayment } from "../payments/cardReaderPaymentEnd.js";

const sessionRouter = express.Router();

// A valid id, and for staff not that of an online Pickup nobody has paid.
const checkSession = [
  checkId,
  asyncRoute(async (req, _res, next) => {
    if (req.user.role !== "guest") await assertNotHidden(req.tenant.restaurantId, req.params.id);
    next();
  }),
];

// Staff read any session of their restaurant; a guest reads only the session
// bound to their table token, even after it is closed.
sessionRouter.get(
  "/:id/bill",
  requireAuth,
  requireRole("employee", "guest"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    if (req.user.role === "guest" && req.user.sessionId !== req.params.id) {
      throw new AppError("NOT_FOUND", "Not found", 404);
    }
    const bill = await getSessionBill(req.tenant, req.params.id);
    // Staff see it too, for information; only a guest acts on it.
    const canPayOnline = await canPayBillOnline(req.tenant.restaurantId, bill);
    const payPanel = await payPanelOf(req.tenant.restaurantId, req.params.id, bill, {
      staff: req.user.role !== "guest",
    });
    const refunds = await listBillRefunds(req.tenant.restaurantId, req.params.id, { guest: req.user.role === "guest" });
    res.status(200).json({ ...bill, refunds, canPayOnline, ...payPanel });
  })
);

// Polled by the guest's app after paying, until the payment exists. Same
// access as the bill: a guest reaches only their own session, even closed.
sessionRouter.get(
  "/:id/receipt-token",
  receiptTokenLimiter,
  requireAuth,
  requireRole("employee", "guest"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    if (req.user.role === "guest" && req.user.sessionId !== req.params.id) {
      throw new AppError("NOT_FOUND", "Not found", 404);
    }
    const result = await getReceiptTokenForSession(req.tenant.restaurantId, req.params.id);
    res.status(result.status === "PAYING" ? 202 : 200).json(result);
  })
);

sessionRouter.post(
  "/:id/close",
  requireAuth,
  requireRole("employee"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    const { unpaidReason } = parseOrThrow(closeSessionSchema, req.body || {});
    const session = await closeSession(
      {
        restaurantId: req.tenant.restaurantId,
        actor: { type: "employee", id: req.user.id, position: req.user.position },
      },
      req.params.id,
      { unpaidReason }
    );
    res.status(200).json({
      id: session._id,
      status: session.status,
      tableId: session.tableId ?? null,
      closedAt: session.closedAt,
    });
  })
);

// Any staff member records that the bill was paid at the table.
sessionRouter.post(
  "/:id/payments",
  requireAuth,
  requireRole("employee"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    const { payment, replayed } = await recordPayment(
      {
        restaurantId: req.tenant.restaurantId,
        requestId: req.id,
        actor: { type: "employee", id: req.user.id, position: req.user.position },
      },
      req.params.id,
      req.body
    );
    res.status(replayed ? 200 : 201).json(payment);
  })
);

// A guest of this session, or staff, starts paying the whole bill online.
// The response sends the browser to the Checkout.
sessionRouter.post(
  "/:id/online-payment",
  requireAuth,
  requireRole("employee", "guest"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    if (req.user.role === "guest" && req.user.sessionId !== req.params.id) {
      throw new AppError("NOT_FOUND", "Not found", 404);
    }
    const { checkout } = parseOrThrow(startOnlinePaymentSchema, req.body ?? {});
    const ctx = { restaurantId: req.tenant.restaurantId, requestId: req.id, checkoutKind: checkout };
    // An app that only knows the hosted Checkout gets the answers it always got.
    if (checkout === CHECKOUT_KIND.IN_APP) await endExpiredOnlinePayment(ctx, req.params.id);
    const result = await startOnlinePayment(ctx, req.params.id);
    res.status(200).json(result);
  })
);

// The Checkout page reads the payment that is running when it opens, reloads or
// is returned to. What it answers can be paid with, so only the guest gets it,
// and nobody may keep it.
sessionRouter.get(
  "/:id/online-payment",
  requireAuth,
  requireRole("guest"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    if (req.user.role === "guest" && req.user.sessionId !== req.params.id) {
      throw new AppError("NOT_FOUND", "Not found", 404);
    }
    res.setHeader("Cache-Control", "no-store");
    const ctx = { restaurantId: req.tenant.restaurantId, requestId: req.id };
    res.status(200).json(await getRunningCheckout(ctx, req.params.id));
  })
);

// The guest went back from the Checkout, or an owner or admin unfreezes the
// bill by hand. Not frozen: nothing to do. Staff win even when Stripe is down;
// a guest then gets 502 and the bill stays frozen until Stripe expires it.
sessionRouter.post(
  "/:id/online-payment/cancel",
  requireAuth,
  requireRole("admin", "guest"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    const isGuest = req.user.role === "guest";
    if (isGuest && req.user.sessionId !== req.params.id) {
      throw new AppError("NOT_FOUND", "Not found", 404);
    }
    const result = await unfreezeBill(
      { restaurantId: req.tenant.restaurantId, requestId: req.id },
      req.params.id,
      { evenIfStripeFails: !isGuest }
    );
    res.status(200).json(result);
  })
);

const staffCtx = (req) => ({
  restaurantId: req.tenant.restaurantId,
  requestId: req.id,
  actor: { type: "employee", id: req.user.id, position: req.user.position },
});

// An owner or admin gives the money of a paid Pickup back (ADR-0012).
sessionRouter.post(
  "/:id/refunds",
  requireAuth,
  requireRole("admin"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    const { refund, replayed } = await refundPickup(staffCtx(req), req.params.id, req.body);
    res.status(replayed ? 200 : 201).json(refund);
  })
);

// An owner or admin has Stripe try a refund again whose money did not go back.
sessionRouter.post(
  "/:id/refunds/:refundId/retry",
  requireAuth,
  requireRole("admin"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    res.status(200).json(await retryRefund(staffCtx(req), req.params.id, req.params.refundId));
  })
);

// Any staff member sends the bill's total to a card reader (ADR-0008). Only
// Stripe's webhook records the Payment.
sessionRouter.post(
  "/:id/card-reader-payment",
  requireAuth,
  requireRole("employee"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    res.status(200).json(await startCardReaderPayment(staffCtx(req), req.params.id, req.body));
  })
);

// Any staff member retries the bill's failed card reader payment on the
// same reader, at the bill's current total.
sessionRouter.post(
  "/:id/card-reader-payment/retry",
  requireAuth,
  requireRole("employee"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    res.status(200).json(await retryCardReaderPayment(staffCtx(req), req.params.id, req.body));
  })
);

// Any staff member cancels the bill's card reader payment: the reader is
// cleared and the bill unfreezes, even when Stripe cannot be reached.
sessionRouter.post(
  "/:id/card-reader-payment/cancel",
  requireAuth,
  requireRole("employee"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    res.status(200).json(await cancelCardReaderPayment(staffCtx(req), req.params.id));
  })
);

// Test mode only: taps a Stripe test card on the Simulated Reader.
sessionRouter.post(
  "/:id/card-reader-payment/test-card",
  requireAuth,
  requireRole("employee"),
  requireTenant,
  checkSession,
  asyncRoute(async (req, res) => {
    res.status(200).json(await presentTestCard(staffCtx(req), req.params.id, req.body));
  })
);

export default sessionRouter;
