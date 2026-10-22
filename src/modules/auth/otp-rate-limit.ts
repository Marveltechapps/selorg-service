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

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const lockedUntil = new Map<string, number>();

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
      // Redis blip: fall through to the process-local bucket.
    }
  }
  return memoryAllow(key, limit, windowMs);
}

function targetKey(target: string): string {
  return String(target || '').trim().toLowerCase();
}

async function assertNotLocked(target: string): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  const redis = getRedisClient();
  if (redis) {
    try {
      const locked = await redis.get(`otp:lock:${id}`);
      if (locked) {
        throw new AppError('Too many failed codes for this number. Try again later.', 429, 'OTP_TARGET_LOCKED');
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
    }
  }
  const until = lockedUntil.get(id) || 0;
  if (until > Date.now()) {
    throw new AppError('Too many failed codes for this number. Try again later.', 429, 'OTP_TARGET_LOCKED');
  }
}

/** Per-phone and per-IP send limit, plus the resend cooldown. Call before an OTP is issued. */
export async function assertOtpSendAllowed(target: string, ip?: string): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  await assertNotLocked(id);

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
    }
  } else if (!memoryAllow(`cooldown:${id}`, 1, cooldownSec * 1000)) {
    throw new AppError(`Please wait ${cooldownSec} seconds before requesting another code.`, 429, 'OTP_COOLDOWN');
  }

  const targetOk = await allow(`send:target:${id}`, SEND_PER_TARGET, WINDOW_MS);
  const ipOk = !ip || (await allow(`send:ip:${ip}`, SEND_PER_IP, WINDOW_MS));
  if (!targetOk || !ipOk) {
    throw new AppError('Too many OTP requests. Please try again later.', 429, 'OTP_RATE_LIMIT');
  }
}

/** Per-phone and per-IP verify limit. Call before a code is checked. */
export async function assertOtpVerifyAllowed(target: string, ip?: string): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  await assertNotLocked(id);
  const targetOk = await allow(`verify:target:${id}`, VERIFY_PER_TARGET, WINDOW_MS);
  const ipOk = !ip || (await allow(`verify:ip:${ip}`, VERIFY_PER_IP, WINDOW_MS));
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
      // Fall through to the process-local counter.
    }
  }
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

/** A session that burned its guesses counts toward a phone/email lock. */
export async function recordFailedOtpSession(target: string): Promise<void> {
  const id = targetKey(target);
  if (!id) return;
  const count = await failureCount(id);
  if (count < FAILED_SESSIONS_BEFORE_LOCK) return;
  lockedUntil.set(id, Date.now() + LOCK_MS);
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.set(`otp:lock:${id}`, '1', 'EX', Math.ceil(LOCK_MS / 1000));
  } catch {
    // The in-memory lock still covers this process.
  }
}
