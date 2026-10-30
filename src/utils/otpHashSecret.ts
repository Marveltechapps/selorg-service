/**
 * Admin OTP hashing secret. Production must set OTP_HASH_SECRET (validated at startup).
 * Non-production may fall back to JWT_SECRET / ADMIN JWT so local tests still work —
 * never to a hard-coded shared string.
 */
import { getAdminJwtSecret } from './auth';

export function getOtpHashSecret(): string {
  const configured = (process.env.OTP_HASH_SECRET || '').trim();
  if (configured) return configured;

  const isProduction = (process.env.NODE_ENV || 'development') === 'production';
  if (isProduction) {
    throw new Error('OTP_HASH_SECRET is required in production');
  }

  // Dev/test: reuse admin JWT secret rather than a published default string.
  return getAdminJwtSecret();
}
