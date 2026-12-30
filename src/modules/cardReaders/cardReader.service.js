import mongoose from "mongoose";
import Restaurant from "../restaurants/restaurant.model.js";
import TableSession from "../ordering/session.model.js";
import { LABEL_FIELDS, namedBillLabelOf } from "../ordering/billLabel.js";
import { tableNumbersOf } from "../tables/tableNumbers.js";
import { CARD_READER_ATTEMPT } from "../payments/billFreeze.js";
import { AppError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { parseOrThrow } from "../../shared/validate.js";
import {
  assertTerminalConfigured,
  createTerminalLocation,
  isStripeTestMode,
  listCardReaders as listStripeReaders,
  registerCardReader,
  removeCardReader as removeStripeReader,
} from "../payouts/stripe.js";
import CardReader from "./cardReader.model.js";
import { addCardReaderSchema, addSimulatedReaderSchema } from "./cardReader.schemas.js";

const notFound = (what = "Card reader") => new AppError("NOT_FOUND", `${what} not found`);

const providerError = (error, message) => {
  if (error instanceof AppError) return error;
  logger.warn({ err: error }, message);
  return new AppError("PAYMENT_PROVIDER_ERROR", message);
};

// The contract's CardReader; busyWith is the bill whose card reader payment
// it is taking now (see busyReaders).
export const serializeCardReader = (reader, busyWith = null) => ({
  id: String(reader._id),
  name: reader.name,
  deviceType: reader.deviceType,
  serialNumber: reader.serialNumber ?? null,
  status: reader.status === "online" ? "online" : "offline",
  simulated: Boolean(reader.simulated),
  busyWith: busyWith ?? null,
  addedAt: reader.createdAt.toISOString(),
});

const loadRestaurant = async (restaurantId) => {
  const restaurant = await Restaurant.findById(restaurantId).select("name legal payoutAccount").lean();
  if (!restaurant) throw notFound("Restaurant");
  return restaurant;
};

const BY_NAME = { name: 1, createdAt: 1, _id: 1 };
const NAME_COLLATION = { locale: "de", strength: 2 };

// The bills whose card reader payment the restaurant's readers are taking
// now, by reader id: { sessionId, tableNumber, kind, pickupNumber, guestName }.
export const busyReaders = async (restaurantId, mongoSession = null) => {
  const paying = await TableSession.find({ restaurantId, ...CARD_READER_ATTEMPT })
    .select(`tableId paymentInProgress.readerId ${LABEL_FIELDS}`)
    .session(mongoSession)
    .lean();
  if (paying.length === 0) return new Map();
  const tableNumbers = await tableNumbersOf(restaurantId, paying.map((session) => session.tableId), mongoSession);
  return new Map(
    paying.map((session) => [
      String(session.paymentInProgress.readerId),
      {
        sessionId: String(session._id),
        tableNumber: tableNumbers.get(String(session.tableId)) ?? null,
        ...namedBillLabelOf(session),
      },
    ])
  );
};

// CARD_READER_BUSY's details: the bill the reader is busy with (busyReaders),
// or all null when that is something outside Plate Vista.
export const busyDetails = ({ tableNumber = null, kind = null, pickupNumber = null, guestName = null } = {}) => ({
  tableNumber,
  kind,
  pickupNumber,
  guestName,
});

// How old a reader's status may be when shown (contract: CardReader.status).
const STATUS_MAX_AGE_MS = 30 * 1000;

const checkedWithin = (reader, maxAgeMs, now) =>
  Boolean(reader.statusCheckedAt) && now - reader.statusCheckedAt.getTime() <= maxAgeMs;

// The restaurant's readers (stored ones, given) with the status Stripe
// reports now, which is stored too. With `maxAgeMs`, Stripe is asked only
// when some reader's stored status is older than that. If Stripe cannot be
// read, they keep the last status it reported.
export const withStripeStatus = async (restaurantId, payoutAccount, readers, { maxAgeMs = 0 } = {}) => {
  if (readers.length === 0 || !payoutAccount?.stripeAccountId || !payoutAccount.terminalLocationId) return readers;
  if (maxAgeMs > 0 && readers.every((reader) => checkedWithin(reader, maxAgeMs, Date.now()))) return readers;
  try {
    const atStripe = new Map(
      (await listStripeReaders({
        stripeAccountId: payoutAccount.stripeAccountId,
        locationId: payoutAccount.terminalLocationId,
      })).map((reader) => [reader.stripeReaderId, reader.status])
    );
    const statusCheckedAt = new Date();
    const fresh = readers.map((reader) => ({
      ...reader,
      status: atStripe.get(reader.stripeReaderId) ?? "offline",
      statusCheckedAt,
    }));
    await CardReader.bulkWrite(
      fresh.map((reader) => ({
        updateOne: {
          filter: { _id: reader._id, restaurantId },
          update: { $set: { status: reader.status, statusCheckedAt } },
        },
      }))
    );
    return fresh;
  } catch (error) {
    logger.warn({ err: error, restaurantId }, "could not read card readers from Stripe; using the stored status");
    return readers;
  }
};

// The restaurant's readers by name, with the status Stripe reported at most
// 30 s ago (the last one it reported, when it cannot be read), and the bill
// each one is taking a payment for (busyReaders).
export const readersWithStatus = async (restaurantId, payoutAccount) => {
  const stored = await CardReader.find({ restaurantId }).sort(BY_NAME).collation(NAME_COLLATION).lean();
  if (stored.length === 0) return { readers: [], busy: new Map() };
  const readers = await withStripeStatus(restaurantId, payoutAccount, stored, { maxAgeMs: STATUS_MAX_AGE_MS });
  return { readers, busy: await busyReaders(restaurantId) };
};

// Every reader, as readersWithStatus gives them.
export const listCardReaders = async (restaurantId) => {
  assertTerminalConfigured();
  const restaurant = await loadRestaurant(restaurantId);
  const account = restaurant.payoutAccount;
  const { readers, busy } = await readersWithStatus(restaurantId, account);

  return {
    items: readers.map((reader) => serializeCardReader(reader, busy.get(String(reader._id)))),
    testMode: isStripeTestMode(),
    payoutAccountReady: Boolean(account?.chargesEnabled),
  };
};

const hasLegalAddress = (legal) =>
  Boolean(legal?.legalName && legal.address?.street && legal.address?.zip && legal.address?.city);

// The restaurant's one Terminal Location, made from its legal address with
// the first reader. Only the first save wins; a concurrent request gets the
// same Location from Stripe through the idempotency key anyway.
const ensureTerminalLocation = async (restaurant) => {
  const account = restaurant.payoutAccount;
  if (account.terminalLocationId) return account.terminalLocationId;
  if (!hasLegalAddress(restaurant.legal)) {
    throw new AppError(
      "RESTAURANT_DETAILS_MISSING",
      "Fill in the restaurant's legal name and address before adding a card reader"
    );
  }
  let locationId;
  try {
    locationId = await createTerminalLocation({
      stripeAccountId: account.stripeAccountId,
      restaurantId: restaurant._id,
      displayName: restaurant.legal.legalName,
      address: restaurant.legal.address,
    });
  } catch (error) {
    throw providerError(error, "The payment provider could not set up the card reader location");
  }
  const saved = await Restaurant.findOneAndUpdate(
    {
      _id: restaurant._id,
      "payoutAccount.stripeAccountId": account.stripeAccountId,
      "payoutAccount.terminalLocationId": { $exists: false },
    },
    { $set: { "payoutAccount.terminalLocationId": locationId } },
    { new: true, projection: { payoutAccount: 1 } }
  ).lean();
  if (saved) return saved.payoutAccount.terminalLocationId;
  const current = await Restaurant.findById(restaurant._id).select("payoutAccount").lean();
  return current?.payoutAccount?.terminalLocationId || locationId;
};

const addReader = async (restaurantId, { name, registrationCode, simulated }) => {
  const restaurant = await loadRestaurant(restaurantId);
  const account = restaurant.payoutAccount;
  if (!account?.stripeAccountId || !account.chargesEnabled) {
    throw new AppError("PAYOUT_ACCOUNT_NOT_READY", "The Payout Account cannot take payments yet.");
  }
  const locationId = await ensureTerminalLocation(restaurant);
  let registered;
  try {
    registered = await registerCardReader({
      stripeAccountId: account.stripeAccountId,
      locationId,
      registrationCode,
      label: name,
      simulated,
    });
  } catch (error) {
    throw providerError(error, "The payment provider could not register the card reader");
  }
  const reader = await CardReader.create({
    restaurantId,
    stripeAccountId: account.stripeAccountId,
    ...registered,
    name,
    simulated,
  });
  return serializeCardReader(reader.toObject());
};

export const addCardReader = async (restaurantId, input) => {
  assertTerminalConfigured();
  const { registrationCode, name } = parseOrThrow(addCardReaderSchema, input || {});
  return addReader(restaurantId, { name, registrationCode, simulated: false });
};

export const addSimulatedReader = async (restaurantId, input) => {
  assertTerminalConfigured();
  const { name } = parseOrThrow(addSimulatedReaderSchema, input || {});
  if (!isStripeTestMode()) {
    throw new AppError("SIMULATED_READER_LIVE_MODE", "Simulated readers exist only in test mode.");
  }
  return addReader(restaurantId, { name, simulated: true });
};

// Removes the reader at Stripe first; if Stripe fails, it stays here too.
// A reader taking a bill's payment is refused: staff cancel that first.
export const removeCardReader = async (restaurantId, id) => {
  assertTerminalConfigured();
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const reader = await CardReader.findOne({ _id: id, restaurantId }).lean();
  if (!reader) throw notFound();
  const busyWith = (await busyReaders(restaurantId)).get(String(reader._id));
  if (busyWith) {
    throw new AppError("CARD_READER_BUSY", "The card reader is taking a payment.", undefined, busyDetails(busyWith));
  }
  try {
    await removeStripeReader({ stripeAccountId: reader.stripeAccountId, stripeReaderId: reader.stripeReaderId });
  } catch (error) {
    throw providerError(error, "The payment provider could not remove the card reader");
  }
  await CardReader.deleteOne({ _id: reader._id, restaurantId });
};
