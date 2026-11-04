/**
 * Staging-only HHD fixed-OTP gate.
 * Default OFF. Production always rejects. Bound to one approved HHD user id.
 */
import mongoose from 'mongoose';
import { HHDUser } from './hhd.models';

/** Sole HHD account permitted for Stage 0 staging test OTP (Phase 14). */
export const APPROVED_HHD_TEST_USER_ID = '6aaa88e2b8bafe384341a694';

export type HhdStagingTestOtpEnv = {
  NODE_ENV?: string;
  ALLOW_HHD_TEST_OTP?: string;
  HHD_OTP_TEST_MOBILE?: string;
  HHD_OTP_TEST_OTP?: string;
  HHD_OTP_TEST_USER_ID?: string;
  PORT?: string;
  MONGO_URI?: string;
};

export function normalizeHhdMobile(raw: string): string {
  return String(raw || '')
    .replace(/\D/g, '')
    .slice(-10);
}

export function mongoDbNameFromUri(uri: string | undefined): string | null {
  if (!uri) return null;
  const db = (uri.split('/').pop() || '').split('?')[0];
  return db || null;
}

/**
 * Pure env gate (no DB). Returns fixed OTP only when every restriction passes.
 * Does not log or return secrets beyond the configured test OTP value for storage.
 */
export function evaluateHhdStagingTestOtpGate(
  requestMobileDigits: string,
  env: HhdStagingTestOtpEnv = process.env,
): { ok: true; otp: string; userId: string } | { ok: false; reason: string } {
  if ((env.NODE_ENV || 'development') === 'production') {
    return { ok: false, reason: 'production_forbidden' };
  }
  if (String(env.ALLOW_HHD_TEST_OTP || '').toLowerCase() !== 'true') {
    return { ok: false, reason: 'flag_disabled' };
  }

  // Fail closed: PORT and Mongo DB name must be present and exact.
  const port = String(env.PORT || '').trim();
  if (port !== '3334') {
    return { ok: false, reason: 'port_not_3334' };
  }

  const dbName = mongoDbNameFromUri(env.MONGO_URI);
  if (dbName !== 'selorg_test_02') {
    return { ok: false, reason: 'mongo_db_not_selorg_test_02' };
  }

  const configuredUserId = String(env.HHD_OTP_TEST_USER_ID || '').trim();
  if (!configuredUserId || configuredUserId !== APPROVED_HHD_TEST_USER_ID) {
    return { ok: false, reason: 'user_id_not_approved' };
  }
  if (!mongoose.Types.ObjectId.isValid(configuredUserId)) {
    return { ok: false, reason: 'user_id_invalid' };
  }

  const testMobile = normalizeHhdMobile(env.HHD_OTP_TEST_MOBILE || '');
  const testOtp = String(env.HHD_OTP_TEST_OTP || '').trim();
  if (testMobile.length !== 10 || !/^\d{4}$/.test(testOtp)) {
    return { ok: false, reason: 'mobile_or_otp_config_invalid' };
  }

  const requestMobile = normalizeHhdMobile(requestMobileDigits);
  if (requestMobile !== testMobile) {
    return { ok: false, reason: 'mobile_mismatch' };
  }

  return { ok: true, otp: testOtp, userId: configuredUserId };
}

/**
 * DB binding: configured user must exist, be active, and own the request mobile.
 */
export async function assertApprovedHhdUserOwnsMobile(
  userId: string,
  requestMobileDigits: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (userId !== APPROVED_HHD_TEST_USER_ID) {
    return { ok: false, reason: 'user_id_not_approved' };
  }
  const user = await HHDUser.findById(userId).select('mobile isActive').lean();
  if (!user) return { ok: false, reason: 'user_not_found' };
  if (user.isActive === false) return { ok: false, reason: 'user_inactive' };
  const owned = normalizeHhdMobile(String((user as { mobile?: string }).mobile || ''));
  const request = normalizeHhdMobile(requestMobileDigits);
  if (!owned || owned !== request) return { ok: false, reason: 'mobile_not_owned_by_user' };
  return { ok: true };
}
