import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { ACCESS_TOKEN_TTL_SECONDS, generateToken } from "../../shared/auth.js";
import { AppError } from "../../shared/errors.js";
import { parseOrThrow } from "../../shared/validate.js";
import { isRestaurantActive } from "../restaurants/status.js";
import Employee from "./employee.model.js";
import RefreshToken from "./refreshToken.model.js";
import User from "./user.model.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * DAY_MS;
// How long one login lasts at most, however often its refresh token rotates.
export const REFRESH_FAMILY_MAX_LIFETIME_MS = 90 * DAY_MS;

const refreshSchema = z.object({
  refreshToken: z.string().min(1, "refreshToken is required").max(200),
});

const hashToken = (token) => createHash("sha256").update(token).digest("hex");

const invalidToken = () => new AppError("UNAUTHORIZED", "Invalid refresh token", 401);

const subjectTypeOf = (account) =>
  account.constructor?.modelName === "Employee" ? "employee" : "user";

// Reload the account on every refresh so a deleted employee or a changed
// position takes effect at the next refresh, not only when the old JWT expires.
// An employee of an inactive restaurant counts as having no account.
const loadAccount = async ({ subjectType, subjectId }) => {
  if (subjectType === "employee") {
    const employee = await Employee.findOne({ _id: subjectId }).setOptions({ skipTenant: true });
    return employee && (await isRestaurantActive(employee.restaurantId)) ? employee : null;
  }
  return User.findById(subjectId);
};

const revokeFamily = (familyId, at = new Date()) =>
  RefreshToken.updateMany({ familyId, revokedAt: null }, { $set: { revokedAt: at } });

const newFamily = () => ({
  familyId: randomUUID(),
  familyExpiresAt: new Date(Date.now() + REFRESH_FAMILY_MAX_LIFETIME_MS),
});

export const issueTokens = async (account, family = newFamily()) => {
  const refreshToken = randomBytes(48).toString("base64url");
  const expiresAt = Math.min(Date.now() + REFRESH_TOKEN_TTL_MS, family.familyExpiresAt.getTime());
  await RefreshToken.create({
    tokenHash: hashToken(refreshToken),
    familyId: family.familyId,
    familyExpiresAt: family.familyExpiresAt,
    subjectType: subjectTypeOf(account),
    subjectId: account._id,
    expiresAt: new Date(expiresAt),
  });
  return {
    tokenType: "Bearer",
    accessToken: generateToken(account),
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    refreshToken,
  };
};

export const rotateRefreshToken = async (input) => {
  const { refreshToken } = parseOrThrow(refreshSchema, input);
  const tokenHash = hashToken(refreshToken);
  const now = new Date();
  // Marking the token used in the same write that checks it means two
  // parallel refreshes with one token cannot both succeed.
  const record = await RefreshToken.findOneAndUpdate(
    { tokenHash, usedAt: null, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
    { new: true }
  );
  if (!record) {
    const known = await RefreshToken.findOne({ tokenHash });
    if (known?.usedAt) await revokeFamily(known.familyId, now);
    throw invalidToken();
  }
  const account = await loadAccount(record);
  if (!account) {
    await revokeFamily(record.familyId, now);
    throw invalidToken();
  }
  const tokens = await issueTokens(account, {
    familyId: record.familyId,
    // Tokens stored before families had an end start their lifetime now.
    familyExpiresAt:
      record.familyExpiresAt ?? new Date(now.getTime() + REFRESH_FAMILY_MAX_LIFETIME_MS),
  });
  // A revocation that ran while this rotation was in flight could not see the
  // new token. Revocation marks the used token too, so checking the family
  // after storing the new token catches it, whichever write came first.
  if (await RefreshToken.exists({ familyId: record.familyId, revokedAt: { $ne: null } })) {
    await revokeFamily(record.familyId);
    throw invalidToken();
  }
  return tokens;
};

// Every device the account is logged in on has to log in again, e.g. after its
// password changed.
export const revokeRefreshTokensOf = (account, at = new Date()) =>
  RefreshToken.updateMany(
    { subjectType: subjectTypeOf(account), subjectId: account._id, revokedAt: null },
    { $set: { revokedAt: at } }
  );

export const revokeRefreshToken = async (input) => {
  const { refreshToken } = parseOrThrow(refreshSchema, input);
  const known = await RefreshToken.findOne({ tokenHash: hashToken(refreshToken) });
  if (known) await revokeFamily(known.familyId);
};
