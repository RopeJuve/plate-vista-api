import { z } from "zod";
import { checkoutKindSchema } from "../ordering/order.schemas.js";

export const recordPaymentSchema = z.object({
  method: z.enum(["CASH", "CARD_TERMINAL"], { error: "method must be CASH or CARD_TERMINAL" }),
  clientPaymentId: z
    .string({ error: "clientPaymentId is required" })
    .trim()
    .min(1, "clientPaymentId is required")
    .max(100, "clientPaymentId must be at most 100 characters")
    // Stripe's Checkout Session and PaymentIntent ids are the clientPaymentId
    // of ONLINE and CARD_READER Payments; staff ids must never take one's place.
    .refine((id) => !/^(cs|pi)_/.test(id), "clientPaymentId must not start with cs_ or pi_"),
  expectedTotalCents: z
    .number({ error: "expectedTotalCents must be a whole number of cents" })
    .int("expectedTotalCents must be a whole number of cents")
    .min(0, "expectedTotalCents must be >= 0"),
});

export const startOnlinePaymentSchema = z.object({ checkout: checkoutKindSchema });

export const refundSchema = z.object({
  reason: z
    .string({ error: "reason is required" })
    .trim()
    .min(1, "reason is required")
    .max(500, "reason must be at most 500 characters"),
  clientRefundId: z
    .string({ error: "clientRefundId is required" })
    .trim()
    .min(1, "clientRefundId is required")
    .max(100, "clientRefundId must be at most 100 characters"),
  // Left out: everything that is left. An empty list never means that.
  lines: z
    .array(
      z.object({
        productId: z.string({ error: "productId is required" }).min(1, "productId is required"),
        quantity: z
          .number({ error: "quantity must be a whole number" })
          .int("quantity must be a whole number")
          .min(1, "quantity must be at least 1"),
      }),
      { error: "lines must be a list of items" }
    )
    .min(1, "lines must name at least one item")
    .refine((lines) => new Set(lines.map(({ productId }) => productId)).size === lines.length, "lines must name each item once")
    .optional(),
});

export const closeSessionSchema = z.object({
  unpaidReason: z
    .string()
    .trim()
    .min(1, "unpaidReason must not be empty")
    .max(500, "unpaidReason must be at most 500 characters")
    .optional(),
});
