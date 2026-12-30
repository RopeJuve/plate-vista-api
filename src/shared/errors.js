export const ErrorCodes = {
  VALIDATION: "VALIDATION",
  NOT_FOUND: "NOT_FOUND",
  OUT_OF_STOCK: "OUT_OF_STOCK",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  JOIN_CODE_REQUIRED: "JOIN_CODE_REQUIRED",
  JOIN_CODE_INVALID: "JOIN_CODE_INVALID",
  INVALID_TRANSITION: "INVALID_TRANSITION",
  SESSION_CLOSED: "SESSION_CLOSED",
  TABLES_DISABLED: "TABLES_DISABLED",
  TABLES_IN_USE: "TABLES_IN_USE",
  PICKUP_DISABLED: "PICKUP_DISABLED",
  // The database still has the index from before Pickups (ordering/pickupReadiness.js).
  PICKUP_UNAVAILABLE: "PICKUP_UNAVAILABLE",
  // A paid Pickup with a ticket that is not served or cancelled is not closed by hand.
  PICKUP_IN_PROGRESS: "PICKUP_IN_PROGRESS",
  ONLINE_PICKUP_PAUSED: "ONLINE_PICKUP_PAUSED",
  RESTAURANT_CLOSED: "RESTAURANT_CLOSED",
  RATE_LIMITED: "RATE_LIMITED",
  RESTAURANT_DETAILS_MISSING: "RESTAURANT_DETAILS_MISSING",
  TSE_SETUP_FAILED: "TSE_SETUP_FAILED",
  TSE_NOT_ACTIVE: "TSE_NOT_ACTIVE",
  BILL_PAID: "BILL_PAID",
  BILL_CHANGED: "BILL_CHANGED",
  BILL_EMPTY: "BILL_EMPTY",
  BILL_UNPAID: "BILL_UNPAID",
  REFUND_UNAVAILABLE: "REFUND_UNAVAILABLE",
  NOTHING_TO_REFUND: "NOTHING_TO_REFUND",
  STRIPE_NOT_CONFIGURED: "STRIPE_NOT_CONFIGURED",
  STRIPE_SIGNATURE_INVALID: "STRIPE_SIGNATURE_INVALID",
  // A webhook event destination set up with the other payload style (thin vs snapshot).
  STRIPE_WEBHOOK_WRONG_PAYLOAD: "STRIPE_WEBHOOK_WRONG_PAYLOAD",
  PAYOUT_ACCOUNT_MISSING: "PAYOUT_ACCOUNT_MISSING",
  ONLINE_PAYMENT_UNAVAILABLE: "ONLINE_PAYMENT_UNAVAILABLE",
  PAYMENT_PROVIDER_ERROR: "PAYMENT_PROVIDER_ERROR",
  BILL_FROZEN: "BILL_FROZEN",
  BILL_PAYING_ONLINE: "BILL_PAYING_ONLINE",
  PAYOUT_ACCOUNT_NOT_READY: "PAYOUT_ACCOUNT_NOT_READY",
  SIMULATED_READER_LIVE_MODE: "SIMULATED_READER_LIVE_MODE",
  CARD_READER_CODE_INVALID: "CARD_READER_CODE_INVALID",
  PAYMENT_IN_PROGRESS: "PAYMENT_IN_PROGRESS",
  CARD_READER_PAYMENT_UNAVAILABLE: "CARD_READER_PAYMENT_UNAVAILABLE",
  CARD_READER_NOT_SIMULATED: "CARD_READER_NOT_SIMULATED",
  CARD_READER_BUSY: "CARD_READER_BUSY",
  CARD_READER_OFFLINE: "CARD_READER_OFFLINE",
  // Internal: the webhook's card reader authorization is not the one the bill is frozen for.
  NOT_FROZEN_FOR_IT: "NOT_FROZEN_FOR_IT",
  // Internal: a completed online payment that cannot pay the bill (a Late Payment, GLOSSARY.md); it is refunded.
  LATE_PAYMENT: "LATE_PAYMENT",
  // The restaurant already has an open Import Draft (GLOSSARY.md); discard it to start another Menu Import.
  IMPORT_DRAFT_OPEN: "IMPORT_DRAFT_OPEN",
  // An item of the Import Draft that is not left out has no price (GLOSSARY.md); it cannot be confirmed.
  IMPORT_DRAFT_PRICE_MISSING: "IMPORT_DRAFT_PRICE_MISSING",
  // An item of the Import Draft that is not left out uses a proposed category whose Station and VAT Rate are not confirmed yet.
  IMPORT_DRAFT_CATEGORY_UNCONFIRMED: "IMPORT_DRAFT_CATEGORY_UNCONFIRMED",
  // The restaurant started 5 Menu Imports in the last 24 hours (ADR-0009); one that found no items does not count.
  MENU_IMPORT_LIMIT_REACHED: "MENU_IMPORT_LIMIT_REACHED",
  // Menu Import cannot reach Claude: the server has no API key (ADR-0009).
  MENU_IMPORT_UNAVAILABLE: "MENU_IMPORT_UNAVAILABLE",
  INTERNAL: "INTERNAL",
};

// Every ErrorCodes key has its HTTP status here (test/unit/errors.test.js).
export const STATUS_BY_CODE = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  OUT_OF_STOCK: 409,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  JOIN_CODE_REQUIRED: 403,
  JOIN_CODE_INVALID: 403,
  INVALID_TRANSITION: 409,
  SESSION_CLOSED: 409,
  TABLES_DISABLED: 409,
  TABLES_IN_USE: 409,
  PICKUP_DISABLED: 409,
  PICKUP_UNAVAILABLE: 409,
  PICKUP_IN_PROGRESS: 409,
  ONLINE_PICKUP_PAUSED: 409,
  RESTAURANT_CLOSED: 409,
  RATE_LIMITED: 429,
  RESTAURANT_DETAILS_MISSING: 422,
  TSE_SETUP_FAILED: 502,
  TSE_NOT_ACTIVE: 412,
  BILL_PAID: 409,
  BILL_CHANGED: 409,
  BILL_EMPTY: 422,
  BILL_UNPAID: 409,
  REFUND_UNAVAILABLE: 409,
  NOTHING_TO_REFUND: 409,
  STRIPE_NOT_CONFIGURED: 503,
  STRIPE_SIGNATURE_INVALID: 400,
  STRIPE_WEBHOOK_WRONG_PAYLOAD: 400,
  PAYOUT_ACCOUNT_MISSING: 409,
  ONLINE_PAYMENT_UNAVAILABLE: 409,
  PAYMENT_PROVIDER_ERROR: 502,
  BILL_FROZEN: 409,
  BILL_PAYING_ONLINE: 409,
  PAYOUT_ACCOUNT_NOT_READY: 409,
  SIMULATED_READER_LIVE_MODE: 409,
  CARD_READER_CODE_INVALID: 422,
  PAYMENT_IN_PROGRESS: 409,
  CARD_READER_PAYMENT_UNAVAILABLE: 409,
  CARD_READER_NOT_SIMULATED: 409,
  CARD_READER_BUSY: 409,
  CARD_READER_OFFLINE: 409,
  NOT_FROZEN_FOR_IT: 409,
  LATE_PAYMENT: 409,
  IMPORT_DRAFT_OPEN: 409,
  IMPORT_DRAFT_PRICE_MISSING: 409,
  IMPORT_DRAFT_CATEGORY_UNCONFIRMED: 409,
  MENU_IMPORT_LIMIT_REACHED: 429,
  MENU_IMPORT_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export class AppError extends Error {
  constructor(code, message, status, details) {
    // A programmer error, not an AppError: an unregistered code would
    // otherwise answer a silent 500.
    if (!Object.hasOwn(ErrorCodes, code)) {
      throw new Error(`AppError: unregistered error code ${code}; add it to ErrorCodes and STATUS_BY_CODE`);
    }
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status ?? STATUS_BY_CODE[code];
    if (details !== undefined) this.details = details;
  }
}

export const isDuplicateKey = (error) =>
  error?.code === 11000 || error?.cause?.code === 11000;

export const duplicateKeyOn = (error) => {
  if (!isDuplicateKey(error)) return null;
  const text = `${error.message || ""} ${error.cause?.message || ""}`;
  if (text.includes("clientOrderId")) return "clientOrderId";
  if (text.includes("clientPaymentId")) return "clientPaymentId";
  if (text.includes("pickup.number")) return "pickupNumber";
  if (text.includes("tableId")) return "tableId";
  if (text.includes("title")) return "title";
  if (text.includes("tableNumber")) return "tableNumber";
  return "unknown";
};
