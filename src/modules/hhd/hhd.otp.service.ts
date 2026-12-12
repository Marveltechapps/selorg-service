import crypto from 'crypto';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import { HHDOTP } from './hhd.models';

const MAX_VERIFY_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 30;
const MAX_SENDS_PER_HOUR = 5;
const LOCKOUT_MINUTES = 15;

function otpSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AppError('Authentication service misconfigured', 500, 'INTERNAL_ERROR');
  }
  return secret;
}

function hashHhdOtp(otp: string): string {
  return crypto.createHmac('sha256', otpSecret()).update(`hhd-otp:${String(otp).trim()}`).digest('hex');
}

/** Hashed codes compare in constant time. Plaintext rows from before hashing still match until they expire. */
function otpMatches(stored: string, otp: string): boolean {
  const hashed = hashHhdOtp(otp);
  const a = Buffer.from(hashed);
  const b = Buffer.from(String(stored || ''));
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  const plain = String(stored || '');
  return plain.length > 0 && plain.length <= 8 && plain === String(otp).trim();
}

function generateOTP(retryCount = 0): string {
  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  if (otp.length !== 4) {
    if (retryCount < 3) return generateOTP(retryCount + 1);
    return otp.padStart(4, '0').slice(0, 4);
  }
  return otp;
}

export type OtpChannel = 'sms' | 'email';

async function assertCanSend(identifier: string): Promise<void> {
  const now = new Date();
  const latest = await HHDOTP.findOne({ identifier }).sort({ createdAt: -1 });
  if (latest?.lockedUntil && latest.lockedUntil > now) {
    throw new AppError('Too many OTP attempts. Please try again later.', 429, 'RATE_LIMITED');
  }
  if (latest?.lastSentAt) {
    const elapsed = (now.getTime() - new Date(latest.lastSentAt).getTime()) / 1000;
    if (elapsed < RESEND_COOLDOWN_SECONDS) {
      throw new AppError(
        `Please wait ${Math.ceil(RESEND_COOLDOWN_SECONDS - elapsed)}s before requesting another OTP`,
        429,
        'RESEND_COOLDOWN',
      );
    }
  }

  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const recentSends = await HHDOTP.countDocuments({
    identifier,
    createdAt: { $gte: hourAgo },
  });
  if (recentSends >= MAX_SENDS_PER_HOUR) {
    throw new AppError('Too many OTP requests for this identity', 429, 'RATE_LIMITED');
  }
}

/** Public rate-limit check used before SMS/email delivery (picker-style). */
export async function ensureCanSendOtp(identifier: string): Promise<void> {
  await assertCanSend(String(identifier).trim().toLowerCase());
}

/**
 * Create (or replace) an OTP for a mobile or email identity.
 */
export async function createOTP(
  identifier: string,
  channel: OtpChannel = 'sms',
  otpOverride?: string,
  options?: { skipRateLimit?: boolean },
): Promise<string> {
  const normalized = String(identifier).trim().toLowerCase();
  logger.info(`[OTP Service] Creating OTP for ${channel}:${normalized}`);

  if (!options?.skipRateLimit) await assertCanSend(normalized);

  const otp = otpOverride != null ? String(otpOverride).trim() : generateOTP();
  const expiresAt = new Date();
  const expireMinutes = Math.max(
    1,
    Math.min(30, parseInt(process.env.OTP_EXPIRE_MINUTES || '5', 10)),
  );
  expiresAt.setMinutes(expiresAt.getMinutes() + expireMinutes);

  try {
    await HHDOTP.deleteMany({ identifier: normalized, isUsed: false });
    // Legacy rows keyed only on mobile
    if (channel === 'sms') {
      await HHDOTP.deleteMany({ mobile: normalized, isUsed: false });
    }
  } catch (e) {
    logger.warn(`[OTP Service] Failed to delete existing OTPs: ${(e as Error).message}`);
  }

  const otpString = String(otp).trim();
  if (!/^\d{4}$/.test(otpString)) throw new Error('Invalid OTP format');

  const created = await Promise.race([
    HHDOTP.create({
      identifier: normalized,
      channel,
      mobile: channel === 'sms' ? normalized : undefined,
      otp: hashHhdOtp(otpString),
      expiresAt,
      lastSentAt: new Date(),
      attemptCount: 0,
    }),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Save OTP timeout')), 5000)),
  ]);

  const saved = await HHDOTP.findById(created._id);
  if (!saved) throw new Error('OTP was not saved correctly');

  logger.info(
    `[OTP Service] OTP created: channel=${channel}, identifier=${normalized}, expires=${expiresAt.toISOString()}`,
  );
  return otpString;
}

/**
 * Verify an OTP — exact string match only (no parseInt fuzzy fallback).
 */
export async function verifyOTP(identifier: string, otp: string): Promise<boolean> {
  const normalized = String(identifier).trim().toLowerCase();
  const normalizedOtp = String(otp).trim();
  logger.info(`[OTP Service] Verifying OTP: identifier=${normalized}`);

  const currentTime = new Date();
  const identity = { $or: [{ identifier: normalized }, { mobile: normalized }] };
  const unlocked = {
    $or: [{ lockedUntil: null }, { lockedUntil: { $exists: false } }, { lockedUntil: { $lte: currentTime } }],
  };

  // One atomic increment per guess. Parallel requests cannot all pass a read-then-save cap.
  const before = await HHDOTP.findOneAndUpdate(
    {
      $and: [
        identity,
        unlocked,
        { isUsed: false, expiresAt: { $gt: currentTime } },
        { $expr: { $lt: [{ $ifNull: ['$attemptCount', 0] }, MAX_VERIFY_ATTEMPTS] } },
      ],
    },
    { $inc: { attemptCount: 1 } },
    { new: false, sort: { createdAt: -1 } },
  ).lean();

  if (!before) {
    const live = await HHDOTP.findOne({
      $and: [identity, { isUsed: false, expiresAt: { $gt: new Date() } }],
    })
      .sort({ createdAt: -1 })
      .select('attemptCount lockedUntil')
      .lean();
    if (
      live &&
      ((live.lockedUntil && live.lockedUntil > new Date()) ||
        (live.attemptCount || 0) >= MAX_VERIFY_ATTEMPTS)
    ) {
      throw new AppError('Too many OTP attempts. Please try again later.', 429, 'RATE_LIMITED');
    }
    logger.warn(`[OTP Service] Verification failed for identifier=${normalized}`);
    return false;
  }

  if (!otpMatches(String(before.otp || ''), normalizedOtp)) {
    if ((before.attemptCount || 0) + 1 >= MAX_VERIFY_ATTEMPTS) {
      await HHDOTP.updateOne(
        { _id: before._id },
        { $set: { lockedUntil: new Date(currentTime.getTime() + LOCKOUT_MINUTES * 60 * 1000) } },
      ).catch(() => {});
      throw new AppError('Too many OTP attempts. Please try again later.', 429, 'RATE_LIMITED');
    }
    logger.warn(`[OTP Service] Verification failed for identifier=${normalized}`);
    return false;
  }

  logger.info(`[OTP Service] OTP match found, marking as used`);
  await HHDOTP.updateOne({ _id: before._id, isUsed: false }, { $set: { isUsed: true } });
  return true;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('hex');
}

export const OTPService = { generateOTP, createOTP, verifyOTP, hashToken, generateRefreshToken };
