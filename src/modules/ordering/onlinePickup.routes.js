import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { getPickupAvailability, startOnlinePickup } from "./onlinePickup.service.js";

// Public, next to the public menu: the guest has no account and no table.
const onlinePickupRouter = express.Router();

onlinePickupRouter.get("/:slug/pickup", asyncRoute(async (req, res) => {
  res.status(200).json(await getPickupAvailability(req.params.slug));
}));

onlinePickupRouter.post("/:slug/pickups", asyncRoute(async (req, res) => {
  const { checkout, replayed } = await startOnlinePickup(req.params.slug, req.body, {
    requestId: req.id,
    clientIp: req.ip,
  });
  res.status(replayed ? 200 : 201).json(checkout);
}));

export default onlinePickupRouter;
