import express from "express";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { requireAuth, requireRole, requireTenant } from "../staff/auth.middleware.js";
import { signMenuSourceUpload } from "../../shared/cloudinary.js";
import {
  confirmCurrentDraft,
  discardCurrentDraft,
  editDraftItem,
  editProposedCategory,
  getCurrentDraft,
  startMenuImport,
} from "./menuImport.service.js";

// Menu Import is for the owner and admins only (GLOSSARY.md).
const menuImportRouter = express.Router();
const manage = [requireAuth, requireRole("admin"), requireTenant];

// What the browser needs to upload one Menu Source to Cloudinary.
menuImportRouter.post("/upload-signature", ...manage, (req, res) => {
  res.status(200).json(signMenuSourceUpload(req.tenant.restaurantId));
});

// Replies before the menu is read: the draft is `reading` until the
// background step has read it.
menuImportRouter.post("/", ...manage, asyncRoute(async (req, res) => {
  res.status(202).json(await startMenuImport(req.tenant.restaurantId, req.body));
}));

menuImportRouter.get("/current", ...manage, asyncRoute(async (req, res) => {
  res.status(200).json(await getCurrentDraft(req.tenant.restaurantId));
}));

menuImportRouter.delete("/current", ...manage, asyncRoute(async (req, res) => {
  await discardCurrentDraft(req.tenant.restaurantId);
  res.status(204).end();
}));

// Saves the reviewer's correction at once; the owner and admins share it.
menuImportRouter.patch("/current/items/:itemId", ...manage, asyncRoute(async (req, res) => {
  res.status(200).json(await editDraftItem(req.tenant.restaurantId, req.params.itemId, req.body));
}));

// Renames a proposed category or sets its Station and VAT Rate, and marks it
// confirmed.
menuImportRouter.patch("/current/categories/:categoryId", ...manage, asyncRoute(async (req, res) => {
  res.status(200).json(await editProposedCategory(req.tenant.restaurantId, req.params.categoryId, req.body));
}));

// Adds the draft's items to the menu, all or none (GLOSSARY.md, Import Draft).
menuImportRouter.post("/current/confirm", ...manage, asyncRoute(async (req, res) => {
  res.status(200).json(await confirmCurrentDraft(req.tenant.restaurantId));
}));

export default menuImportRouter;
