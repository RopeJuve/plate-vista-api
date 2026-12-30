import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { cancelOnlinePickup, getPickupAvailability, startOnlinePickup } from "./onlinePickup.service.js";

// Public, next to the public menu: the guest has no account and no table.
const onlinePickupRouter = express.Router();

onlinePickupRouter.get("/:slug/pickup", asyncRoute(async (req, res) => {
  res.status(200).json(await getPickupAvailability(req.params.slug));
}));

onlinePickupRouter.post("/:slug/pickups", asyncRoute(async (req, res) => {
  const { checkout, replayed } = await startOnlinePickup(req.params.slug, req.body, { requestId: req.id });
  res.status(replayed ? 200 : 201).json(checkout);
}));

onlinePickupRouter.post("/:slug/pickups/:pickupToken/cancel", asyncRoute(async (req, res) => {
  const { slug, pickupToken } = req.params;
  res.status(200).json(await cancelOnlinePickup(slug, pickupToken, { requestId: req.id }));
}));

export default onlinePickupRouter;
