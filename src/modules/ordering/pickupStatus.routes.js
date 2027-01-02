import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { pickupStatusLimiter } from "../../shared/rateLimiters.js";
import { cancelOnlinePickup, getPickupCheckout } from "./onlinePickup.service.js";
import { getPickupStatus, issuePickupGuestToken } from "./pickupStatus.service.js";

// Public: the guest opens their Pickup by its link, without signing in.
const pickupStatusRouter = express.Router();

pickupStatusRouter.use(pickupStatusLimiter);

// It changes from minute to minute and has a name on it.
pickupStatusRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

pickupStatusRouter.get("/:pickupToken", asyncRoute(async (req, res) => {
  res.status(200).json(await getPickupStatus(req.params.pickupToken));
}));

pickupStatusRouter.get("/:pickupToken/checkout", asyncRoute(async (req, res) => {
  res.status(200).json(await getPickupCheckout(req.params.pickupToken, { requestId: req.id }));
}));

pickupStatusRouter.post("/:pickupToken/guest-token", asyncRoute(async (req, res) => {
  res.status(200).json(await issuePickupGuestToken(req.params.pickupToken));
}));

pickupStatusRouter.post("/:pickupToken/cancel", asyncRoute(async (req, res) => {
  res.status(200).json(await cancelOnlinePickup(req.params.pickupToken, { requestId: req.id }));
}));

export default pickupStatusRouter;
