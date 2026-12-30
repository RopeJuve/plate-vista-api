import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { receiptLimiter } from "../../shared/rateLimiters.js";
import { getReceipt, getRefundReceipt } from "./receipt.service.js";

const receiptRouter = express.Router();

// Public: guests open their receipt by link or QR code, without signing in.
receiptRouter.get(
  "/:receiptToken",
  receiptLimiter,
  asyncRoute(async (req, res) => {
    res.status(200).json(await getReceipt(req.params.receiptToken));
  })
);

// A Refund's own receipt (ADR-0012), as public as the Payment's.
export const refundReceiptRouter = express.Router();
refundReceiptRouter.get(
  "/:receiptToken",
  receiptLimiter,
  asyncRoute(async (req, res) => {
    res.status(200).json(await getRefundReceipt(req.params.receiptToken));
  })
);

export default receiptRouter;
