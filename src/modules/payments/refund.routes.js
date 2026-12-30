import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { requireAuth, requireRole, requireTenant } from "../staff/auth.middleware.js";
import { listOnlinePaymentRefunds } from "./latePayment.service.js";
import { listRefundsNeedingAttention } from "./refund.service.js";

// Mounted under /api/v1/restaurant. "admin" also admits the owner.
const refundRouter = express.Router();
const manage = [requireAuth, requireRole("admin"), requireTenant];

refundRouter.get("/online-payment-refunds", ...manage, asyncRoute(async (req, res) => {
  res.status(200).json(await listOnlinePaymentRefunds(req.tenant.restaurantId, req.query));
}));

// Refunds whose money has not gone back yet, across bills (#162).
refundRouter.get("/refunds/attention", ...manage, asyncRoute(async (req, res) => {
  res.status(200).json(await listRefundsNeedingAttention(req.tenant.restaurantId));
}));

export default refundRouter;
