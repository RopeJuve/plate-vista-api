import { z } from "zod";
import { isValidKey } from "../shared/crypto.js";

export const FISKALY_DEFAULT_BASE_URL = "https://kassensichv-middleware.fiskaly.com/api/v2";
// The Claude model the menu reader uses (ADR-0009).
export const MENU_READER_DEFAULT_MODEL = "claude-opus-5-5";

const emptyToUndefined = (value) =>
  value == null || value === "" ? undefined : value;

// A Stripe key reads <kind>_<mode>_<random>, such as pk_test_...
const stripeModeOf = (key) => key.split("_")[1];

const schema = z
  .object({
    JWT_SECRET: z.string().min(1, "JWT_SECRET is required"),
    MONGO_DB_URL: z.string().min(1, "MONGO_DB_URL is required"),
    PORT: z.coerce.number().int().positive().default(8080),
    CORS_ORIGIN: z.string().optional(),
    DEPLOY_TARGET: z.enum(["local", "vercel", "render"]).default("local"),
    RENDER_INTERNAL_URL: z.string().url().optional(),
    INTERNAL_SECRET: z.string().min(16).optional(),
    NODE_ENV: z.string().optional(),
    LOG_LEVEL: z.string().optional(),
    SENTRY_DSN: z.string().optional(),
    TRUST_PROXY: z.coerce.number().int().min(0).optional(),
    ALLOW_LEGACY_WS_TOKEN: z.enum(["true", "false"]).default("true"),
    FISKALY_API_KEY: z.string().optional(),
    FISKALY_API_SECRET: z.string().optional(),
    FISKALY_BASE_URL: z.string().url().default(FISKALY_DEFAULT_BASE_URL),
    ENCRYPTION_KEY: z
      .string()
      .refine(isValidKey, "ENCRYPTION_KEY must be base64 that decodes to 32 bytes")
      .optional(),
    ENABLE_JOBS: z.enum(["true", "false"]).default("false"),
    STRIPE_SECRET_KEY: z.string().optional(),
    // Goes to guests' browsers for the in-app Checkout, so never a secret key.
    STRIPE_PUBLISHABLE_KEY: z.string().startsWith("pk_", "must be Stripe's publishable key (pk_...)").optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    // Signing secret of the event destination for Accounts v2 thin events.
    STRIPE_ACCOUNT_WEBHOOK_SECRET: z.string().optional(),
    // The platform fee in basis points; 0 sends no application fee.
    STRIPE_APPLICATION_FEE_BPS: z.coerce.number().int().min(0).max(10000).default(0),
    GUEST_APP_URL: z.string().url().optional(),
    DASHBOARD_URL: z.string().url().optional(),
    // Without it Menu Import is unavailable.
    ANTHROPIC_API_KEY: z.string().optional(),
    MENU_READER_MODEL: z.string().min(1).default(MENU_READER_DEFAULT_MODEL),
  })
  .superRefine((value, ctx) => {
    const { STRIPE_SECRET_KEY: secretKey, STRIPE_PUBLISHABLE_KEY: publishableKey } = value;
    if (secretKey && publishableKey && stripeModeOf(secretKey) !== stripeModeOf(publishableKey)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STRIPE_PUBLISHABLE_KEY"],
        message: "must belong to the same Stripe mode, test or live, as STRIPE_SECRET_KEY",
      });
    }
    if (value.NODE_ENV === "production") {
      for (const name of ["FISKALY_API_KEY", "FISKALY_API_SECRET", "ENCRYPTION_KEY"]) {
        if (!value[name]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `${name} is required when NODE_ENV=production`,
          });
        }
      }
    }
    if (value.DEPLOY_TARGET !== "local" && !value.CORS_ORIGIN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CORS_ORIGIN"],
        message: `CORS_ORIGIN is required when DEPLOY_TARGET=${value.DEPLOY_TARGET}`,
      });
    }
    if (value.DEPLOY_TARGET === "vercel") {
      if (!value.RENDER_INTERNAL_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["RENDER_INTERNAL_URL"],
          message: "RENDER_INTERNAL_URL is required when DEPLOY_TARGET=vercel",
        });
      }
      if (!value.INTERNAL_SECRET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["INTERNAL_SECRET"],
          message: "INTERNAL_SECRET is required when DEPLOY_TARGET=vercel",
        });
      }
    }
    if (value.DEPLOY_TARGET === "render" && !value.INTERNAL_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["INTERNAL_SECRET"],
        message: "INTERNAL_SECRET is required when DEPLOY_TARGET=render",
      });
    }
  });

export const loadEnv = (source = process.env) => {
  const normalized = {
    JWT_SECRET: source.JWT_SECRET,
    MONGO_DB_URL: source.MONGO_DB_URL,
    PORT: emptyToUndefined(source.PORT),
    CORS_ORIGIN: emptyToUndefined(source.CORS_ORIGIN),
    DEPLOY_TARGET: emptyToUndefined(source.DEPLOY_TARGET),
    RENDER_INTERNAL_URL: emptyToUndefined(source.RENDER_INTERNAL_URL),
    INTERNAL_SECRET: emptyToUndefined(source.INTERNAL_SECRET),
    NODE_ENV: emptyToUndefined(source.NODE_ENV),
    LOG_LEVEL: emptyToUndefined(source.LOG_LEVEL),
    SENTRY_DSN: emptyToUndefined(source.SENTRY_DSN),
    TRUST_PROXY: emptyToUndefined(source.TRUST_PROXY),
    ALLOW_LEGACY_WS_TOKEN: emptyToUndefined(source.ALLOW_LEGACY_WS_TOKEN),
    FISKALY_API_KEY: emptyToUndefined(source.FISKALY_API_KEY),
    FISKALY_API_SECRET: emptyToUndefined(source.FISKALY_API_SECRET),
    FISKALY_BASE_URL: emptyToUndefined(source.FISKALY_BASE_URL),
    ENCRYPTION_KEY: emptyToUndefined(source.ENCRYPTION_KEY),
    ENABLE_JOBS: emptyToUndefined(source.ENABLE_JOBS),
    STRIPE_SECRET_KEY: emptyToUndefined(source.STRIPE_SECRET_KEY),
    STRIPE_PUBLISHABLE_KEY: emptyToUndefined(source.STRIPE_PUBLISHABLE_KEY),
    STRIPE_WEBHOOK_SECRET: emptyToUndefined(source.STRIPE_WEBHOOK_SECRET),
    STRIPE_ACCOUNT_WEBHOOK_SECRET: emptyToUndefined(source.STRIPE_ACCOUNT_WEBHOOK_SECRET),
    STRIPE_APPLICATION_FEE_BPS: emptyToUndefined(source.STRIPE_APPLICATION_FEE_BPS),
    GUEST_APP_URL: emptyToUndefined(source.GUEST_APP_URL),
    DASHBOARD_URL: emptyToUndefined(source.DASHBOARD_URL),
    ANTHROPIC_API_KEY: emptyToUndefined(source.ANTHROPIC_API_KEY),
    MENU_READER_MODEL: emptyToUndefined(source.MENU_READER_MODEL),
  };
  const parsed = schema.safeParse(normalized);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    const error = new Error(`Invalid environment: ${message}`);
    error.name = "ConfigError";
    throw error;
  }
  return {
    ...parsed.data,
    port: parsed.data.PORT,
    corsOrigins: parsed.data.CORS_ORIGIN
      ? parsed.data.CORS_ORIGIN.split(",").map((origin) => origin.trim()).filter(Boolean)
      : [],
  };
};
