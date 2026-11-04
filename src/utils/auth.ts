import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose, { Schema } from 'mongoose';
import { getRedisClient } from '../database/redis';
import { logger } from './logger';

function revokedKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

interface RevokedTokenDoc {
  _id: string;
  expiresAt: Date;
}

const revokedTokenSchema = new Schema<RevokedTokenDoc>(
  {
    _id: { type: String },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'revoked_tokens' },
);
revokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RevokedToken =
  mongoose.models.RevokedToken || mongoose.model<RevokedTokenDoc>('RevokedToken', revokedTokenSchema);

function revocationStoreReady(): boolean {
  return mongoose.connection.readyState === 1;
}

/**
 * Logout and account-deletion revocations. The process-local map covers this
 * instance immediately; Redis shares the revocation across instances and restarts.
 */
class TokenBlocklist {
  private blocklist = new Map<string, number>();
  /** Per-token-hash "not revoked" memo — never stores allow/deny for a user identity. */
  private negativeUntilMs = new Map<string, number>();
  private cleanInterval: NodeJS.Timeout | null = null;
  private static readonly CLEAN_INTERVAL_MS = 5 * 60 * 1000;
  /**
   * Short TTL for Redis/Mongo negative hits. Revoke on this process clears the entry via
   * `remember()` so logout is immediate here. Cross-process revoke may lag up to this TTL
   * until clustering ships a shared invalidation path — keep small.
   */
  private static readonly NEGATIVE_TTL_MS = Math.min(
    30_000,
    Math.max(1_000, Number(process.env.AUTH_BLOCKLIST_NEGATIVE_TTL_MS) || 10_000),
  );
  private static readonly NEGATIVE_MAX = 20_000;

  private startCleanInterval() {
    if (this.cleanInterval) return;
    this.cleanInterval = setInterval(() => {
      const now = Math.floor(Date.now() / 1000);
      let removed = 0;
      for (const [token, exp] of this.blocklist.entries()) {
        if (exp <= now) {
          this.blocklist.delete(token);
          removed++;
        }
      }
      const nowMs = Date.now();
      for (const [key, until] of this.negativeUntilMs.entries()) {
        if (until <= nowMs) this.negativeUntilMs.delete(key);
      }
      if (removed > 0) logger.debug('Token blocklist cleanup', { removed });
    }, TokenBlocklist.CLEAN_INTERVAL_MS);
    this.cleanInterval.unref?.();
  }

  private memoryHas(token: string): boolean {
    const exp = this.blocklist.get(token);
    if (!exp) return false;
    if (exp <= Math.floor(Date.now() / 1000)) {
      this.blocklist.delete(token);
      return false;
    }
    return true;
  }

  private rememberNegative(key: string) {
    if (this.negativeUntilMs.size >= TokenBlocklist.NEGATIVE_MAX) {
      const first = this.negativeUntilMs.keys().next().value;
      if (first) this.negativeUntilMs.delete(first);
    }
    this.negativeUntilMs.set(key, Date.now() + TokenBlocklist.NEGATIVE_TTL_MS);
    this.startCleanInterval();
  }

  private clearNegative(key: string) {
    this.negativeUntilMs.delete(key);
  }

  remember(token: string, exp: number) {
    if (!token || !exp) return;
    this.blocklist.set(token, exp);
    // Immediate block on this process: drop any "not revoked" memo for this token hash.
    this.clearNegative(revokedKey(token));
    this.startCleanInterval();
  }

  async persist(token: string, exp: number): Promise<void> {
    const ttl = exp - Math.floor(Date.now() / 1000);
    if (ttl <= 0) return;
    const key = revokedKey(token);
    this.clearNegative(key);
    const redis = getRedisClient();
    if (redis) {
      try {
        await redis.set(`auth:revoked:${key}`, '1', 'EX', ttl);
        return;
      } catch (err) {
        logger.warn('token blocklist redis write failed', { error: (err as Error).message });
      }
    }
    if (!revocationStoreReady()) return;
    try {
      await RevokedToken.updateOne(
        { _id: key },
        { $set: { expiresAt: new Date(exp * 1000) } },
        { upsert: true },
      );
    } catch (err) {
      logger.warn('token blocklist mongo write failed', { error: (err as Error).message });
    }
  }

  async has(token: string): Promise<boolean> {
    if (!token) return false;
    // Positive revoke always wins (same-process logout/block is immediate).
    if (this.memoryHas(token)) return true;
    const key = revokedKey(token);
    const negUntil = this.negativeUntilMs.get(key);
    if (negUntil && negUntil > Date.now()) return false;
    const redis = getRedisClient();
    if (redis) {
      try {
        const hit = await redis.get(`auth:revoked:${key}`);
        if (!hit) {
          this.rememberNegative(key);
          return false;
        }
        const ttl = await redis.ttl(`auth:revoked:${key}`);
        if (ttl > 0) this.remember(token, Math.floor(Date.now() / 1000) + ttl);
        return true;
      } catch (err) {
        logger.warn('token blocklist redis read failed', { error: (err as Error).message });
      }
    }
    if (!revocationStoreReady()) return false;
    try {
      const row = await RevokedToken.findById(key).lean<RevokedTokenDoc | null>();
      if (!row?.expiresAt || row.expiresAt.getTime() <= Date.now()) {
        this.rememberNegative(key);
        return false;
      }
      this.remember(token, Math.floor(row.expiresAt.getTime() / 1000));
      return true;
    } catch (err) {
      logger.warn('token blocklist mongo read failed', { error: (err as Error).message });
      return false;
    }
  }
}

export const tokenBlocklist = new TokenBlocklist();

/** Revoke a raw JWT until its own expiry. Safe to call with an invalid token. */
export async function revokeToken(token: string): Promise<void> {
  if (!token) return;
  try {
    const decoded = jwt.decode(token) as { exp?: number } | null;
    if (decoded?.exp && decoded.exp > Math.floor(Date.now() / 1000)) {
      tokenBlocklist.remember(token, decoded.exp);
      await tokenBlocklist.persist(token, decoded.exp);
    }
  } catch {
    // Still succeed so the client can clear local state.
  }
}

// --- OTP helpers -----------------------------------------------------------

const OTP_LENGTH = Number(process.env.OTP_LENGTH) || 4;
const OTP_TTL_SECONDS = Number(process.env.OTP_TTL_SECONDS) || 300;

/** Resolved lazily (not at module load) so it always reflects post-validateEnvironment() state. */
function getOtpPepper(): string {
  const pepper = process.env.OTP_PEPPER || process.env.CUSTOMER_JWT_SECRET || process.env.JWT_SECRET;
  if (!pepper) throw new Error('OTP_PEPPER (or CUSTOMER_JWT_SECRET / JWT_SECRET) is required but not set');
  return pepper;
}

/** CSPRNG-backed OTP — do not use Math.random() for authentication codes. */
export function generateOtp(length: number = OTP_LENGTH): string {
  const min = 10 ** (length - 1);
  const max = 10 ** length;
  return String(crypto.randomInt(min, max));
}

export function hashOtp(otp: string): string {
  return crypto.createHmac('sha256', getOtpPepper()).update(String(otp)).digest('hex');
}

export function verifyOtp(otp: string, hash: string): boolean {
  const computed = hashOtp(otp);
  const a = Buffer.from(computed);
  const b = Buffer.from(String(hash || ''));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getOtpExpiryDate(ttlSeconds: number = OTP_TTL_SECONDS): Date {
  return new Date(Date.now() + ttlSeconds * 1000);
}

// --- JWT helpers -------------------------------------------------------------

/**
 * Both getters throw rather than fall back to a placeholder secret when unset — the getter
 * is the enforcement point, since callers (scripts, tests) may bypass server.ts's
 * validateEnvironment() bootstrap check.
 */
export function getCustomerJwtSecret(): string {
  const secret = process.env.CUSTOMER_JWT_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error('CUSTOMER_JWT_SECRET (or JWT_SECRET) is required but not set');
  return secret;
}

export function getAdminJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required but not set');
  return secret;
}

export function signCustomerToken(payload: Record<string, unknown>, expiresInSeconds: number): string {
  return jwt.sign(payload, getCustomerJwtSecret(), { expiresIn: expiresInSeconds });
}

export function verifyCustomerToken<T = Record<string, unknown>>(token: string): T {
  return jwt.verify(token, getCustomerJwtSecret()) as T;
}
