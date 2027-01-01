import { timingSafeEqual } from "node:crypto";
import express from "express";
import { z } from "zod";
import { ACCOUNT_CHANGES, closeEmployeeSocketsLocal } from "../../realtime/accountSockets.js";
import { deliverLocal } from "../../realtime/events.js";
import { SIGN_KINDS, signLater } from "../tse/signing.service.js";
import { readImportDraftLater } from "../menuImports/menuImport.service.js";

const emitSchema = z.object({
  restaurantId: z.string().regex(/^[a-f\d]{24}$/i),
  sessionId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  fanout: z.boolean().optional(),
  audience: z.enum(["staff"]).optional(),
  message: z.object({
    type: z.literal("event"),
    event: z.string().min(1),
    data: z.unknown(),
  }),
});

// Vercel's ping that a payment or an order waits for its signature (ADR-0005).
const signSchema = z.object({
  kind: z.enum(Object.values(SIGN_KINDS)),
  id: z.string().regex(/^[a-f\d]{24}$/i),
});

// Vercel's ping that an Import Draft waits to be read (ADR-0005, ADR-0009).
const readMenuSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i),
});

// Vercel's ping that an employee was deleted or changed position.
const closeEmployeeSocketsSchema = z.object({
  restaurantId: z.string().regex(/^[a-f\d]{24}$/i),
  employeeId: z.string().regex(/^[a-f\d]{24}$/i),
  change: z.enum(Object.values(ACCOUNT_CHANGES)),
});

const secretsMatch = (header) => {
  const expected = process.env.INTERNAL_SECRET || "";
  const received = typeof header === "string" ? header : "";
  if (!expected || !received) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
};

// Every internal route: the shared secret first, then a valid body, then
// the work, answered with 202.
const internalRoute = (schema, handle) => (req, res) => {
  if (!secretsMatch(req.get("x-internal-secret"))) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "VALIDATION", message: "Invalid payload" });
  }
  handle(parsed.data);
  return res.status(202).json({ ok: true });
};

const internalRouter = express.Router();

internalRouter.post("/emit", internalRoute(emitSchema, deliverLocal));
internalRouter.post(
  "/close-employee-sockets",
  internalRoute(closeEmployeeSocketsSchema, closeEmployeeSocketsLocal)
);
internalRouter.post("/sign", internalRoute(signSchema, signLater));
internalRouter.post("/read-menu", internalRoute(readMenuSchema, ({ id }) => readImportDraftLater(id)));

export default internalRouter;
