// Registers the guest app's domain on the restaurants' Payout Accounts, so that
// Apple Pay and the other methods that need it work on our own Checkout
// (ADR-0013). It only ever adds payment methods: a failure is logged and tried
// again later, and never reaches the caller.
import Restaurant from "../restaurants/restaurant.model.js";
import { logger } from "../../shared/logger.js";
import { assertOnlinePaymentsConfigured, registerPaymentMethodDomain } from "./stripe.js";

const RETRY_MS = 15 * 60_000;
// Longer than the Stripe calls of one registration can take together.
const LEASE_MS = 60_000;

const HAS_ACCOUNT = { "payoutAccount.stripeAccountId": { $type: "string" } };

// Null when there is nothing to register: no address, or one without https
// (development), where wallets don't work anyway.
const checkoutDomain = () => {
  const url = URL.parse(process.env.GUEST_APP_URL ?? "");
  return url?.protocol === "https:" ? url.hostname : null;
};

const passed = (field, now) => ({ $or: [{ [field]: null }, { [field]: { $lte: now } }] });
const unleased = (now) => passed("payoutAccount.checkoutDomain.lockedUntil", now);
const due = (domain, now) => ({
  "payoutAccount.checkoutDomain.registered": { $ne: domain },
  $and: [unleased(now), passed("payoutAccount.checkoutDomain.nextTryAt", now)],
});

// Takes the Payout Account for one registration, so that two at once never
// register the domain twice. The next try is set first: should this one die
// halfway, the sweep comes back to it.
const claim = (restaurantId, filter, now) =>
  Restaurant.findOneAndUpdate(
    { _id: restaurantId, ...HAS_ACCOUNT, ...filter },
    {
      $set: {
        "payoutAccount.checkoutDomain.lockedUntil": new Date(now.getTime() + LEASE_MS),
        "payoutAccount.checkoutDomain.nextTryAt": new Date(now.getTime() + RETRY_MS),
      },
      $unset: { "payoutAccount.checkoutDomain.registered": "" },
    },
    { new: true, projection: { payoutAccount: 1 } }
  ).lean();

// Returns what registerPaymentMethodDomain says, { failed: error }, or null when
// the claim's filter did not match. Never throws.
const register = async (restaurantId, domain, filter, now) => {
  const log = { restaurantId: String(restaurantId), domain };
  try {
    const claimed = await claim(restaurantId, filter, now);
    if (!claimed) return null;
    const { stripeAccountId } = claimed.payoutAccount;
    log.stripeAccountId = stripeAccountId;
    const save = (update) =>
      Restaurant.updateOne({ _id: restaurantId, "payoutAccount.stripeAccountId": stripeAccountId }, update);
    let result;
    try {
      result = await registerPaymentMethodDomain({ stripeAccountId, domain });
    } catch (error) {
      await save({ $unset: { "payoutAccount.checkoutDomain.lockedUntil": "" } });
      throw error;
    }
    await save({ $set: { "payoutAccount.checkoutDomain": { registered: domain } } });
    if (result.inactive.length > 0) {
      logger.warn({ ...log, inactive: result.inactive }, "the Checkout's domain is registered, but not active for every payment method");
    }
    return result;
  } catch (error) {
    logger.warn({ ...log, err: error }, "could not register the Checkout's domain on the Payout Account; trying again later");
    return { failed: error };
  }
};

// For a Payout Account that can take charges: does nothing when the domain is
// registered already or a failed try is too recent.
export const ensureCheckoutDomain = async (restaurantId, { now = new Date() } = {}) => {
  const domain = checkoutDomain();
  if (domain) await register(restaurantId, domain, due(domain, now), now);
};

// Returns how many Payout Accounts were tried.
export const registerDueCheckoutDomains = async ({ now = new Date(), limit = 20 } = {}) => {
  const domain = checkoutDomain();
  if (!domain || !process.env.STRIPE_SECRET_KEY) return 0;
  const found = await Restaurant.find({ "payoutAccount.chargesEnabled": true, ...HAS_ACCOUNT, ...due(domain, now) })
    .sort({ "payoutAccount.checkoutDomain.nextTryAt": 1 })
    .limit(limit)
    .select("_id")
    .lean();
  for (const { _id } of found) await register(_id, domain, due(domain, now), now);
  return found.length;
};

// For the operator's script: asks Stripe about every Payout Account, whatever
// we stored, and reports what came of it. `busy` ones were being registered by
// a server at that moment.
export const registerCheckoutDomainOnAllAccounts = async () => {
  assertOnlinePaymentsConfigured();
  const domain = checkoutDomain();
  if (!domain) throw new Error("GUEST_APP_URL must be an https address to register its domain");
  const restaurants = await Restaurant.find(HAS_ACCOUNT).sort({ _id: 1 }).select("payoutAccount.stripeAccountId").lean();
  const report = { domain, accounts: restaurants.length, registered: 0, alreadyRegistered: 0, switchedOff: 0, busy: 0, failed: [] };
  for (const { _id, payoutAccount } of restaurants) {
    const now = new Date();
    const result = await register(_id, domain, unleased(now), now);
    if (!result) report.busy += 1;
    else if (result.failed) {
      report.failed.push({ restaurantId: String(_id), stripeAccountId: payoutAccount.stripeAccountId, reason: result.failed.message });
    } else report[result.outcome] += 1;
  }
  return report;
};
