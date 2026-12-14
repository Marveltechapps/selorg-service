import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { getCustomerJwtSecret, signCustomerToken, tokenBlocklist } from '../../utils/auth';
import { sanitizeCustomerEmail } from '../../utils/customerDisplay';
import { CustomerRefreshToken, CustomerUser } from './auth.model';

/** Access JWT lifetime. Unchanged default (7 days) so existing installs keep working. */
export function customerAccessTtlSeconds(): number {
  const configured = Number(process.env.JWT_ACCESS_EXPIRES_SECONDS);
  return Number.isFinite(configured) && configured > 0 ? configured : 7 * 24 * 60 * 60;
}

/** Sliding refresh-session window. Matches the HSD refresh token (30 days). */
export function customerRefreshTtlDays(): number {
  const days = parseInt(process.env.CUSTOMER_REFRESH_EXPIRE_DAYS || '30', 10);
  if (!Number.isFinite(days) || days < 1 || days > 365) return 30;
  return days;
}

/**
 * A second request that presents a token we just rotated is a race (two API
 * calls refreshing together), not a stolen token. Family revocation waits
 * until the reuse is outside this window.
 */
export const REFRESH_REUSE_GRACE_MS = 30_000;

export interface CustomerTokenPair {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

type SessionUser = {
  _id?: unknown;
  phoneNumber?: string | null;
  email?: string | null;
  status?: string | null;
};

function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('hex');
}

function refreshExpiry(): Date {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + customerRefreshTtlDays());
  return expiresAt;
}

export async function revokeCustomerRefreshToken(refreshToken: string): Promise<void> {
  if (!refreshToken) return;
  await CustomerRefreshToken.updateOne(
    { tokenHash: hashRefreshToken(refreshToken), revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
}

export async function revokeAllCustomerRefreshTokens(userId: unknown): Promise<void> {
  if (!userId) return;
  await CustomerRefreshToken.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
}

function assertUsableAccount(user: SessionUser | null): asserts user is SessionUser {
  if (!user) throw new AppError('Invalid or expired refresh token', 401, 'REFRESH_TOKEN_INVALID');
  if (user.status === 'blocked') {
    throw new AppError('Your account has been blocked. Please contact support.', 403, 'ACCOUNT_BLOCKED');
  }
  if (user.status === 'inactive') {
    throw new AppError('This account is closed. Please contact support.', 403, 'ACCOUNT_INACTIVE');
  }
}

export async function issueCustomerSession(user: SessionUser): Promise<CustomerTokenPair> {
  assertUsableAccount(user);
  if (user._id == null) {
    throw new AppError('Invalid account', 401, 'REFRESH_TOKEN_INVALID');
  }
  const publicEmail = sanitizeCustomerEmail(user.email);
  const accessToken = signCustomerToken(
    {
      sub: String(user._id),
      phoneNumber: user.phoneNumber,
      email: publicEmail || undefined,
      typ: 'customer',
    },
    customerAccessTtlSeconds(),
  );
  const refreshToken = generateRefreshToken();
  await CustomerRefreshToken.create({
    userId: user._id,
    tokenHash: hashRefreshToken(refreshToken),
    expiresAt: refreshExpiry(),
    revokedAt: null,
  });
  return { accessToken, refreshToken, expiresInSeconds: customerAccessTtlSeconds() };
}

/**
 * Rotates a refresh token. The previous token is claimed in one write so two
 * refreshes cannot both succeed. Reuse outside the grace window revokes every
 * refresh session for that customer.
 */
export async function refreshCustomerSession(refreshToken: string): Promise<CustomerTokenPair> {
  if (!refreshToken) throw new AppError('refreshToken is required', 400, 'VALIDATION_ERROR');
  const tokenHash = hashRefreshToken(refreshToken);
  const now = new Date();
  const newRefresh = generateRefreshToken();
  const newHash = hashRefreshToken(newRefresh);
  const stored = await CustomerRefreshToken.findOneAndUpdate(
    { tokenHash, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { revokedAt: now, replacedBy: newHash } },
    { new: false },
  );
  if (!stored) {
    const replayed = await CustomerRefreshToken.findOne({ tokenHash }).select('userId revokedAt').lean();
    if (replayed?.revokedAt) {
      const age = now.getTime() - new Date(replayed.revokedAt).getTime();
      if (age > REFRESH_REUSE_GRACE_MS) {
        await revokeAllCustomerRefreshTokens(replayed.userId);
      }
    }
    throw new AppError('Invalid or expired refresh token', 401, 'REFRESH_TOKEN_INVALID');
  }

  let user: SessionUser | null;
  try {
    user = await CustomerUser.findById(stored.userId).select('_id phoneNumber email status').lean<SessionUser | null>();
  } catch (err) {
    // The claim already burned the presented token. Put it back so a database
    // blip does not force a new OTP, and does not look like token reuse.
    await CustomerRefreshToken.updateOne({ _id: stored._id }, { $set: { revokedAt: null, replacedBy: null } });
    throw err;
  }
  assertUsableAccount(user);
  const publicEmail = sanitizeCustomerEmail(user.email);
  const accessToken = signCustomerToken(
    {
      sub: String(user._id),
      phoneNumber: user.phoneNumber,
      email: publicEmail || undefined,
      typ: 'customer',
    },
    customerAccessTtlSeconds(),
  );
  try {
    await CustomerRefreshToken.create({
      userId: user._id,
      tokenHash: newHash,
      expiresAt: refreshExpiry(),
      revokedAt: null,
    });
  } catch (err) {
    await CustomerRefreshToken.updateOne({ _id: stored._id }, { $set: { revokedAt: null, replacedBy: null } });
    throw err;
  }
  return { accessToken, refreshToken: newRefresh, expiresInSeconds: customerAccessTtlSeconds() };
}

/**
 * Existing installs only have an access JWT. While that JWT is still valid,
 * mint the first refresh token so the next expiry does not force a new OTP.
 * An expired access token cannot bootstrap — that would turn a dead bearer
 * into a long-lived session.
 */
export async function bootstrapCustomerRefresh(accessToken: string): Promise<CustomerTokenPair> {
  if (!accessToken) throw new AppError('refreshToken is required', 400, 'VALIDATION_ERROR');
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(accessToken, getCustomerJwtSecret()) as jwt.JwtPayload;
  } catch (err) {
    const name = (err as Error).name;
    if (name === 'TokenExpiredError') {
      throw new AppError('Your session has expired. Please sign in again.', 401, 'AUTH_TOKEN_EXPIRED');
    }
    throw new AppError('Invalid authentication token.', 401, 'AUTH_TOKEN_INVALID');
  }
  if (String(payload.typ || '').toLowerCase() === 'picker') {
    throw new AppError('Token is not valid for the customer API.', 401, 'AUTH_WRONG_AUDIENCE');
  }
  if (await tokenBlocklist.has(accessToken)) {
    throw new AppError('This session has been revoked. Please sign in again.', 401, 'AUTH_TOKEN_REVOKED');
  }
  const userId = String(payload.sub || '');
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    throw new AppError('Invalid authentication token.', 401, 'AUTH_TOKEN_INVALID');
  }
  const user = await CustomerUser.findById(userId).select('_id phoneNumber email status').lean<SessionUser | null>();
  if (!user) throw new AppError('Invalid authentication token.', 401, 'AUTH_TOKEN_INVALID');
  return issueCustomerSession(user);
}
