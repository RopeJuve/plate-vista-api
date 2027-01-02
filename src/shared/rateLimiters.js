import rateLimit, { ipKeyGenerator, MemoryStore } from "express-rate-limit";
import { AppError } from "./errors.js";

// Applied to login and registration endpoints to slow down credential
// stuffing / brute-force and registration-spam attempts.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts, please try again later" },
});

// Guards join-code guessing on POST /auth/table/:qrCode. Only failed scans
// count, and the key includes the table, so a full restaurant sharing one
// Wi-Fi IP is not throttled by normal scanning.
export const tableJoinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.qrCode}`,
  message: {
    code: "RATE_LIMITED",
    message: "Too many wrong join codes, please ask staff for help",
  },
});

// Guards the public receipt endpoint against token guessing and scraping.
// 60 a minute leaves room for a guest reloading their receipt.
export const receiptLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: "RATE_LIMITED", message: "Too many requests, please try again later" },
});

// Guards GET /sessions/:id/receipt-token, which the guest's app polls after
// paying until the payment lands. Its own budget, so polling never eats into
// the allowance for opening the receipt itself.
export const receiptTokenLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: "RATE_LIMITED", message: "Too many requests, please try again later" },
});

// Guards a Pickup's status page (its status, Checkout, guest token and cancel) against
// token guessing and scraping. Guests waiting at one counter often share its
// Wi-Fi, and each reads again on every event, so it is looser than a receipt's.
export const pickupStatusLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: "RATE_LIMITED", message: "Too many requests, please try again later" },
});

// Guards starting online Pickups (POST /r/:slug/pickups) against floods of fake
// checkouts. Per client and restaurant: 30 leaves room for several guests on
// one Wi-Fi, and nobody can use up another client's or restaurant's allowance.
// Called rather than mounted: only the service knows whether a request starts
// a new checkout or repeats one, and repeats must neither count nor be refused.
const PICKUP_CHECKOUT_LIMIT = 30;
const pickupCheckouts = new MemoryStore();
pickupCheckouts.init({ windowMs: 15 * 60 * 1000 });

// Counts one new checkout. Throws RATE_LIMITED when there are too many.
export const countPickupCheckout = async ({ clientIp, restaurantId }) => {
  const { totalHits, resetTime } = await pickupCheckouts.increment(`${ipKeyGenerator(clientIp)}:${restaurantId}`);
  if (totalHits <= PICKUP_CHECKOUT_LIMIT) return;
  throw new AppError("RATE_LIMITED", "Too many online pickups were started from here, please try again later", undefined, {
    retryAfterMs: Math.max(0, resetTime.getTime() - Date.now()),
  });
};
