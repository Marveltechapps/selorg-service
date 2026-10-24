import mongoose, { Schema } from 'mongoose';
import { appConfig } from '../../config/env';
import { getRedisClient } from '../../database/redis';
import { AppError } from '../../utils/AppError';

const WINDOW_MS = 15 * 60 * 1000;
const SEND_PER_TARGET = 5;
const SEND_PER_IP = 10;
const VERIFY_PER_TARGET = 20;
const VERIFY_PER_IP = 30;
const FAILED_SESSIONS_BEFORE_LOCK = 5;
const LOCK_MS = 60 * 60 * 1000;

/** Rider, picker, and handheld sign-in share a hub network. Their counters stay separate from customers. */
export type OtpAudience = 'customer' | 'workforce';

const WORKFORCE_SEND_PER_IP = 80;
const WORKFORCE_VERIFY_PER_IP = 200;
const WORKFORCE_DAILY_SEND_PER_IP = 400;
const WORKFORCE_DAILY_VERIFY_PER_IP = 800;

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const lockedUntil = new Map<string, number>();

interface OtpCounterDoc {
  _id: string;
  count: number;
  resetAt: Date;
}

const otpCounterSchema = new Schema<OtpCounterDoc>(
  {
    _id: { type: String },
    count: { type: Number, required: true },
    resetAt: { type: Date, required: true },
  },
  { collection: 'otp_counters' },
);

const OtpCounter =
  mongoose.models.OtpCounter || mongoose.model<OtpCounterDoc>('OtpCounter', otpCounterSchema);

function mongoReady(): boolean {
  return mongoose.connection.readyState === 1;
}

/** Shared counter when Redis is down, so every API process sees the same OTP limits. */
async function mongoIncr(key: string, windowMs: number, depth = 0): Promise<number | null> {
  if (!mongoReady() || depth > 2) return null;
  const now = new Date();
  const resetAt = new Date(now.getTime() + windowMs);
  try {
    const reset = await OtpCounter.findOneAndUpdate(
      { _id: key, resetAt: { $lte: now } },
      { $set: { count: 1, resetAt } },
      { new: true },
    ).lean<OtpCounterDoc | null>();
    if (reset) return reset.count;
    try {
      const created = await OtpCounter.create({ _id: key, count: 1, resetAt });
      return created.count;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    const bumped = await OtpCounter.findOneAndUpdate(
      { _id: key, resetAt: { $gt: now } },
      { $inc: { count: 1 } },
      { new: true },
    ).lean<OtpCounterDoc | null>();
    if (bumped) return bumped.count;
    return mongoIncr(key, windowMs, depth + 1);
  } catch {
    return null;
  }
}

async function mongoLocked(id: string): Promise<boolean | null> {
  if (!mongoReady()) return null;
  try {
    const row = await OtpCounter.findById(`lock:${id}`).lean<OtpCounterDoc | null>();
    if (!row?.resetAt) return false;
    return row.resetAt.getTime() > Date.now();
  } catch {
    return null;
  }
}

async function mongoSetLock(id: string): Promise<void> {
  if (!mongoReady()) return;
  try {
    await OtpCounter.updateOne(
      { _id: `lock:${id}` },
      { $set: { count: 1, resetAt: new Date(Date.now() + LOCK_MS) } },
      { upsert: true },
    );
  } catch {
    // This process still keeps the in-memory lock.
  }
}

function memoryAllow(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const row = buckets.get(key);
  if (!row || row.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  row.count += 1;
  return row.count <= limit;
}

async function allow(key: string, limit: number, windowMs: number): Promise<boolean> {
  const redis = getRedisClient();
  if (redis) {
    try {
      const redisKey = `otp:${key}`;
      const count = await redis.incr(redisKey);
      if (count === 1) await redis.expire(redisKey, Math.ceil(windowMs / 1000));
      return count <= limit;
    } catch {
      // Redis blip: fall through to the shared Mongo counter.
    }
  }
  const shared = await mongoIncr(key, windowMs);
  if (shared !== null) return shared <= limit;
  return memoryAllow(key, limit, windowMs);
}

function targetKey(target: string): string {
  return String(target || '').trim().toLowerCase();
}

async function assertNotLocked(lockId: string, message: string): Promise<void> {
  if (!lockId || lockId.endsWith(':')) return;
  const redis = getRedisClient();
  let redisAnswered = false;
  if (redis) {
    try {
      const locked = await redis.get(`otp:lock:${lockId}`);
      redisAnswered = true;
      if (locked) throw new AppError(message, 429, 'OTP_TARGET_LOCKED');
    } catch (err) {
      if (err instanceof AppError) throw err;
    }
  }
  if (!redisAnswered) {
    const shared = await mongoLocked(lockId);
    if (shared) throw new AppError(message, 429, 'OTP_TARGET_LOCKED');
  }
  const until = lockedUntil.get(lockId) || 0;
  if (until > Date.now()) throw new AppError(message, 429, 'OTP_TARGET_LOCKED');
}

function networkLockMessage(): string {
  return 'Too many failed codes from this network. Try again later.';
}

function phoneLockMessage(): string {
  return 'Too many failed codes for this number. Try again later.';
}

function ipAllowance(audience: OtpAudience, kind: 'send' | 'verify', daily: boolean): { prefix: string; limit: number } {
  if (audience === 'workforce') {
    if (kind === 'send') {
      return daily
        ? { prefix: 'send:day:ip:workforce:', limit: WORKFORCE_DAILY_SEND_PER_IP }
        : { prefix: 'send:ip:workforce:', limit: WORKFORCE_SEND_PER_IP };
    }
    return daily
      ? { prefix: 'verify:day:ip:workforce:', limit: WORKFORCE_DAILY_VERIFY_PER_IP }
      : { prefix: 'verify:ip:workforce:', limit: WORKFORCE_VERIFY_PER_IP };
  }
  if (kind === 'send') {
    return daily
      ? { prefix: 'send:day:ip:', limit: DAILY_SEND_PER_IP }
      : { prefix: 'send:ip:', limit: SEND_PER_IP };
  }
  return daily
    ? { prefix: 'verify:day:ip:', limit: DAILY_VERIFY_PER_IP }
    : { prefix: 'verify:ip:', limit: VERIFY_PER_IP };
}

/** Per-phone and per-IP send limit, plus the resend cooldown. Call before an OTP is issued. */
export async function assertOtpSendAllowed(
  target: string,
  ip?: string,
  audience: OtpAudience = 'customer',
): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  if (audience === 'workforce') {
    await assertNotLocked(`phone:${id}`, phoneLockMessage());
  } else {
    const caller = String(ip || '').trim();
    if (caller) await assertNotLocked(`ip:${caller}`, networkLockMessage());
  }

  const cooldownSec = Math.max(1, appConfig.otp.resendCooldownSeconds);
  const redis = getRedisClient();
  if (redis) {
    try {
      const reserved = await redis.set(`otp:cooldown:${id}`, '1', 'EX', cooldownSec, 'NX');
      if (reserved !== 'OK') {
        throw new AppError(
          `Please wait ${cooldownSec} seconds before requesting another code.`,
          429,
          'OTP_COOLDOWN',
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (!(await allow(`cooldown:${id}`, 1, cooldownSec * 1000))) {
        throw new AppError(`Please wait ${cooldownSec} seconds before requesting another code.`, 429, 'OTP_COOLDOWN');
      }
    }
  } else if (!(await allow(`cooldown:${id}`, 1, cooldownSec * 1000))) {
    throw new AppError(`Please wait ${cooldownSec} seconds before requesting another code.`, 429, 'OTP_COOLDOWN');
  }

  const targetOk = await allow(`send:target:${id}`, SEND_PER_TARGET, WINDOW_MS);
  const sendIp = ipAllowance(audience, 'send', false);
  const ipOk = !ip || (await allow(`${sendIp.prefix}${ip}`, sendIp.limit, WINDOW_MS));
  if (!targetOk || !ipOk) {
    throw new AppError('Too many OTP requests. Please try again later.', 429, 'OTP_RATE_LIMIT');
  }
}

/** Per-phone and per-IP verify limit. Call before a code is checked. */
export async function assertOtpVerifyAllowed(
  target: string,
  ip?: string,
  audience: OtpAudience = 'customer',
): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  if (audience === 'workforce') {
    await assertNotLocked(`phone:${id}`, phoneLockMessage());
  } else {
    const caller = String(ip || '').trim();
    if (caller) await assertNotLocked(`ip:${caller}`, networkLockMessage());
  }
  const targetOk = await allow(`verify:target:${id}`, VERIFY_PER_TARGET, WINDOW_MS);
  const verifyIp = ipAllowance(audience, 'verify', false);
  const ipOk = !ip || (await allow(`${verifyIp.prefix}${ip}`, verifyIp.limit, WINDOW_MS));
  if (!targetOk || !ipOk) {
    throw new AppError('Too many OTP attempts. Please try again later.', 429, 'OTP_RATE_LIMIT');
  }
}

async function failureCount(id: string): Promise<number> {
  const redis = getRedisClient();
  if (redis) {
    try {
      const count = await redis.incr(`otp:fail:${id}`);
      if (count === 1) await redis.expire(`otp:fail:${id}`, Math.ceil(LOCK_MS / 1000));
      return count;
    } catch {
      // Fall through to the shared Mongo counter.
    }
  }
  const shared = await mongoIncr(`fail:${id}`, LOCK_MS);
  if (shared !== null) return shared;
  const key = `failcount:${id}`;
  const now = Date.now();
  const row = buckets.get(key);
  if (!row || row.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + LOCK_MS });
    return 1;
  }
  row.count += 1;
  return row.count;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_SEND_PER_TARGET = 8;
const DAILY_SEND_PER_IP = 30;
const DAILY_VERIFY_PER_TARGET = 40;
const DAILY_VERIFY_PER_IP = 80;

async function assertDaily(
  target: string,
  ip: string | undefined,
  kind: 'send' | 'verify',
  audience: OtpAudience,
): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  const perTarget = kind === 'send' ? DAILY_SEND_PER_TARGET : DAILY_VERIFY_PER_TARGET;
  const targetOk = await allow(`${kind}:day:target:${id}`, perTarget, DAY_MS);
  const caller = String(ip || '').trim();
  const dailyIp = ipAllowance(audience, kind, true);
  const ipOk = !caller || (await allow(`${dailyIp.prefix}${caller}`, dailyIp.limit, DAY_MS));
  if (!targetOk || !ipOk) {
    throw new AppError(
      kind === 'send'
        ? 'Too many OTP requests today. Please try again tomorrow.'
        : 'Too many OTP attempts today. Please try again tomorrow.',
      429,
      'OTP_RATE_LIMIT',
    );
  }
}

/** Per-number and per-IP cap for a calendar day, on top of the 15-minute window. */
export async function assertOtpDailySendAllowed(
  target: string,
  ip?: string,
  audience: OtpAudience = 'customer',
): Promise<void> {
  await assertDaily(target, ip, 'send', audience);
}

/** Per-number and per-IP verify cap for a calendar day. */
export async function assertOtpDailyVerifyAllowed(
  target: string,
  ip?: string,
  audience: OtpAudience = 'customer',
): Promise<void> {
  await assertDaily(target, ip, 'verify', audience);
}

/**
 * Locks the caller who burned the codes.
 * Customers are locked by network. Riders and pickers are locked by phone, so one person at a hub cannot block the Wi-Fi.
 */
export async function recordFailedOtpSession(
  target: string,
  ip?: string,
  audience: OtpAudience = 'customer',
): Promise<void> {
  const lockId = audience === 'workforce'
    ? `phone:${targetKey(target)}`
    : `ip:${String(ip || '').trim()}`;
  if (!lockId || lockId.endsWith(':')) return;
  const count = await failureCount(lockId);
  if (count < FAILED_SESSIONS_BEFORE_LOCK) return;
  lockedUntil.set(lockId, Date.now() + LOCK_MS);
  const redis = getRedisClient();
  if (redis) {
    try {
      await redis.set(`otp:lock:${lockId}`, '1', 'EX', Math.ceil(LOCK_MS / 1000));
      return;
    } catch {
      // Fall through to the shared Mongo lock.
    }
  }
  await mongoSetLock(lockId);
}
