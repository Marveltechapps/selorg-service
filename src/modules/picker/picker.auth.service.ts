import crypto from 'crypto';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import {
  PickerUser,
  PickerOtp,
  PickerShiftAssignment,
  PickerAttendance,
  PickerActionLog,
  pickerDisplayRole,
  parseWorkforceRole,
  type WorkforceRole,
} from './picker.models';
import { PickerOnboardingApplication } from './picker.rider.models';
import { generateOtp } from '../../utils/auth';
import { AppError } from '../../utils/AppError';
import {
  assertOtpDailySendAllowed,
  assertOtpDailyVerifyAllowed,
  assertOtpSendAllowed,
  assertOtpVerifyAllowed,
  recordFailedOtpSession,
} from '../auth/otp-rate-limit';
import {
  deliverOtpToEmail,
  deliverOtpToPhone,
  raceOtpDelivery,
  type RacedOtpDelivery,
} from '../../services/otpDelivery.service';
import { pickerConfig, toApiAccountStatus } from './picker.config';
import {
  EMAIL_EXISTS_MESSAGE,
  PHONE_EXISTS_MESSAGE,
  gateAuthIntent,
  nextScreenForUser,
  parseAuthIntent,
} from './picker.auth.intent';
import { logger } from '../../utils/logger';
import { claimPublicId, workforcePublicPrefix } from '../../utils/publicUserId';
import { emitOpsUpdate } from '../../services/realtime.service';
import {
  fixedOtpForAppReviewPhone,
  isAppReviewHhdPhone,
  reviewWorkforceRoleForPhone,
} from '../app-review/app-review.identity';
import { getBrand } from '../../config/brand';

/**
 * Picker (rider) authentication: OTP issue/verify over SMS, WhatsApp and email,
 * plus session lifecycle (logout, refresh).
 *
 * Delivery uses the same shared SMS/email providers as Customer auth
 * (`otpDelivery.service` → `sms.service` / `email.service`). The OTP is stored
 * before the provider responds. The HTTP call waits only up to
 * `OTP_DELIVERY_WAIT_MS` so a slow gateway cannot turn into a proxy 502.
 * Production still returns 502 when a provider rejects the message inside that window.
 *
 * Tokens carry `aud: 'picker'` so a rider token can never be replayed against the
 * admin or customer middlewares, and a `sid` claim that must match
 * `PickerUser.sessionToken` — which is what makes logout and refresh able to
 * invalidate every outstanding token for a rider.
 */

function resolvePickerJwtSecret(): string {
  const secret = process.env.PICKER_JWT_SECRET || process.env.JWT_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('PICKER_JWT_SECRET or JWT_SECRET must be set in production');
  }
  return 'picker-app-secret-change-in-production';
}
const JWT_SECRET = resolvePickerJwtSecret();
const OTP_EXPIRE_MINUTES = parseInt(process.env.OTP_EXPIRE_MINUTES || '5', 10);

function isNonProduction(): boolean {
  return process.env.NODE_ENV !== 'production';
}
const RIDER_APP_NAME = process.env.RIDER_APP_NAME || getBrand().appNames.rider;

function riderEmailFrom(): string | undefined {
  return (
    process.env.RIDER_EMAIL_FROM ||
    process.env.PICKER_EMAIL_FROM ||
    process.env.EMAIL_FROM ||
    undefined
  );
}

export const PICKER_TOKEN_AUDIENCE = 'picker';

function tokenTtlDays(): number {
  const days = pickerConfig.tokenTtlDays;
  return Number.isFinite(days) && days >= 1 && days <= 30 ? Math.floor(days) : 7;
}

function hashPickerOtp(otp: string): string {
  return crypto.createHmac('sha256', JWT_SECRET).update(`picker-otp:${String(otp).trim()}`).digest('hex');
}

/** Hashed codes compare in constant time. Plaintext rows from before hashing still match until they expire. */
function otpMatches(stored: string, otp: string): boolean {
  const hashed = hashPickerOtp(otp);
  const a = Buffer.from(hashed);
  const b = Buffer.from(String(stored || ''));
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  const plain = String(stored || '');
  return plain.length > 0 && plain.length <= 8 && plain === String(otp).trim();
}

function otpPattern(): RegExp {
  return new RegExp(`^\\d{${pickerConfig.otpLength}}$`);
}

async function guardOtpSend(identifier: string, ip?: string): Promise<PickerAuthResult | null> {
  try {
    await assertOtpSendAllowed(identifier, ip, 'workforce');
    await assertOtpDailySendAllowed(identifier, ip, 'workforce');
  } catch (err) {
    if (err instanceof AppError) {
      return {
        success: false,
        message: err.message,
        errorCode: 'OTP_RATE_LIMITED',
        statusCode: err.statusCode,
      };
    }
    throw err;
  }
  return null;
}

async function guardOtpVerify(identifier: string, ip?: string): Promise<PickerAuthResult | null> {
  try {
    await assertOtpVerifyAllowed(identifier, ip, 'workforce');
    await assertOtpDailyVerifyAllowed(identifier, ip, 'workforce');
  } catch (err) {
    if (err instanceof AppError) {
      return {
        success: false,
        message: err.message,
        errorCode: 'OTP_RATE_LIMITED',
        statusCode: err.statusCode,
      };
    }
    throw err;
  }
  return null;
}

export type PickerNextScreen = 'main' | 'onboarding' | 'pending_review' | 'rejected' | 'suspended';

export interface PickerAuthUserDto {
  id: string;
  phone: string | null;
  email: string | null;
  name: string | null;
  loginMethod: 'mobile' | 'whatsapp' | 'email';
  status: ReturnType<typeof toApiAccountStatus>;
  onboardingCompleted: boolean;
  rejectedReason: string | null;
  role: string;
  workforceRole: WorkforceRole | null;
}

export interface PickerAuthResult {
  success: boolean;
  message: string;
  errorCode?: string;
  statusCode?: number;
  token?: string;
  expiresAt?: string;
  isNewUser?: boolean;
  user?: PickerAuthUserDto;
  nextScreen?: PickerNextScreen;
  onboardingStatus?: 'ONBOARDING_REQUIRED' | 'ONBOARDING_COMPLETED';
  channel?: string;
  retryAfterSeconds?: number;
  /** Truthful provider outcome — only present on send/resend OTP. */
  deliveryStatus?: 'sent' | 'failed' | 'pending';
}

// ─── Normalisation ────────────────────────────────────────────────────────────

function normalizePhone(phone: unknown): string | null {
  const raw = String(phone ?? '').replace(/\D/g, '');
  let digits = raw;
  if (raw.length === 12 && raw.startsWith('91')) digits = raw.slice(2);
  else if (raw.length === 11 && raw.startsWith('0')) digits = raw.slice(1);
  else if (raw.length > 10) digits = raw.slice(-10);
  if (digits.length !== 10 || /^0+$/.test(digits)) return null;
  return digits;
}

function normalizeEmail(email: unknown): string | null {
  const s = String(email ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

// ─── OTP storage + throttling ─────────────────────────────────────────────────

/**
 * Enforces the send throttle before an OTP is generated or delivered.
 *
 * `sendCount`/`windowStartedAt` live on the OTP record rather than the per-send
 * `attempts` counter precisely because `storeOtp` resets `attempts` — without a
 * separate window, resending would reset the verify cap indefinitely.
 */
async function reserveSendSlot(identifier: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = new Date();
  const windowMs = pickerConfig.otpThrottleWindowMinutes * 60000;
  const record = await PickerOtp.findOne({ identifier });

  if (record?.windowStartedAt && now.getTime() - new Date(record.windowStartedAt).getTime() < windowMs) {
    if ((record.sendCount || 0) >= pickerConfig.otpMaxSendsPerWindow) {
      const retryAfterSeconds = Math.ceil(
        (new Date(record.windowStartedAt).getTime() + windowMs - now.getTime()) / 1000,
      );
      return { allowed: false, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  // First send, or the previous window has elapsed — start a fresh one.
  if (record) {
    record.windowStartedAt = now;
    record.sendCount = 0;
    await record.save();
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

async function storeOtp(identifier: string, otp: string): Promise<void> {
  const expiresAt = new Date(Date.now() + OTP_EXPIRE_MINUTES * 60000);
  const existing = (await PickerOtp.findOne({ identifier }).select('sendCount windowStartedAt').lean()) as { windowStartedAt?: Date } | null;
  const windowStartedAt = existing?.windowStartedAt || new Date();
  await PickerOtp.findOneAndUpdate(
    { identifier },
    {
      $set: { identifier, otp: hashPickerOtp(otp), expiresAt, attempts: 0, verified: false, windowStartedAt },
      $inc: { sendCount: 1 },
    },
    { upsert: true, new: true },
  );
}

type OtpCheck = { ok: true } | { ok: false; errorCode: 'OTP_EXPIRED' | 'OTP_RATE_LIMITED' | 'INCORRECT_OTP' };

/**
 * Validates an OTP without marking it verified. Wrong attempts still increment
 * the counter. Call `consumeOtp` only after the login/signup side-effects succeed
 * so a correct OTP + ACCOUNT_NOT_FOUND (login intent) can be retried as signup.
 */
async function matchOtp(identifier: string, otp: string): Promise<OtpCheck> {
  const max = pickerConfig.otpMaxVerifyAttempts;
  const now = new Date();
  // One atomic increment per guess. Parallel requests cannot all pass a read-then-save cap.
  const before = await PickerOtp.findOneAndUpdate(
    { identifier, verified: false, expiresAt: { $gt: now }, attempts: { $lt: max } },
    { $inc: { attempts: 1 } },
    { new: false },
  ).lean() as { otp?: string; attempts?: number } | null;
  if (!before) {
    const live = await PickerOtp.findOne({ identifier, verified: false, expiresAt: { $gt: new Date() } }).select('_id').lean();
    return { ok: false, errorCode: live ? 'OTP_RATE_LIMITED' : 'OTP_EXPIRED' };
  }
  if (!otpMatches(String(before.otp || ''), otp)) {
    if ((before.attempts || 0) + 1 >= max) return { ok: false, errorCode: 'OTP_RATE_LIMITED' };
    return { ok: false, errorCode: 'INCORRECT_OTP' };
  }
  return { ok: true };
}

async function consumeOtp(identifier: string): Promise<void> {
  await PickerOtp.findOneAndUpdate(
    { identifier, verified: false },
    { $set: { verified: true } },
  );
}

// ─── Tokens ───────────────────────────────────────────────────────────────────

function signToken(userId: string, sessionToken: string, workforceRole?: string | null): { token: string; expiresAt: string } {
  const role = parseWorkforceRole(workforceRole);
  const token = jwt.sign(
    {
      sub: userId,
      userId,
      id: userId,
      sid: sessionToken,
      ...(role ? { workforceRole: role } : {}),
    },
    JWT_SECRET,
    { expiresIn: `${tokenTtlDays()}d`, audience: PICKER_TOKEN_AUDIENCE },
  );
  return { token, expiresAt: new Date(Date.now() + tokenTtlDays() * 86400000).toISOString() };
}

/** Rotates the rider's session and returns a token bound to it. */
// ─── Work session vs app session ────────────────────────────────────────────
// The backend is the source of truth for check-in: a STARTED shift booking or
// an open attendance record is the work session. Logging out, a restart, a
// dropped network or an expired token only end the *app* session; they must
// never close or hide the work session. Only an explicit checkout or the
// backend auto-checkout (shift-end rules) does that.

/** The picker's open work session, if any, with the time it began. */
export async function activeWorkSession(pickerId: string): Promise<{ since: Date } | null> {
  if (!mongoose.isValidObjectId(pickerId)) return null;
  const userId = new mongoose.Types.ObjectId(pickerId);
  const [assignment, attendance] = await Promise.all([
    PickerShiftAssignment.findOne({ userId, status: 'STARTED' }).select('startedAt').lean() as Promise<{ startedAt?: Date } | null>,
    PickerAttendance.findOne({ userId, punchOut: null }).select('punchIn').lean() as Promise<{ punchIn?: Date } | null>,
  ]);
  if (!assignment && !attendance) return null;
  return { since: assignment?.startedAt || attendance?.punchIn || new Date() };
}

type LoginUser = {
  _id: unknown;
  sessionToken?: string | null;
  sessionStartedAt?: Date | null;
  workforceRole?: string | null;
  isOnline?: boolean;
  onlineSince?: Date | null;
  emergencyContact?: { relation?: unknown } | null;
  save: (options?: { validateModifiedOnly?: boolean }) => Promise<unknown>;
};

/**
 * OTP login only changes the session. A full document save re-validates every
 * stored field, so a legacy `emergencyContact.relation: null` (or any other
 * old enum) rejected a correct OTP. Validate the fields this login touched.
 */
async function saveLoginChanges(user: LoginUser): Promise<void> {
  const relation = user.emergencyContact?.relation;
  if (user.emergencyContact && (relation == null || String(relation).trim() === '')) {
    user.emergencyContact.relation = '';
  }
  await user.save({ validateModifiedOnly: true });
}

async function issueSession(user: LoginUser): Promise<{ token: string; expiresAt: string }> {
  const sessionToken = crypto.randomUUID();
  user.sessionToken = sessionToken;
  // Sliding window: every login and refresh resets the session clock (like HSD refresh rotation).
  user.sessionStartedAt = new Date();
  // Re-login / refresh while a shift is still running: restore the on-duty
  // state from the backend work session (repairs older logouts that cleared it).
  const work = await activeWorkSession(String(user._id));
  if (work && !user.isOnline) {
    user.isOnline = true;
    user.onlineSince = work.since;
  }
  await saveLoginChanges(user);
  return signToken(String(user._id), sessionToken, user.workforceRole);
}

/** Kept for callers that only need a signed token for an already-persisted session. */
function buildToken(user: { _id: unknown; sessionToken?: string | null; workforceRole?: string | null }): string {
  return signToken(String(user._id), user.sessionToken || crypto.randomUUID(), user.workforceRole).token;
}

function applyClientWorkforceRole(user: { workforceRole?: WorkforceRole | string | null }, client?: WorkforceRole): void {
  if (!client) return;
  if (!user.workforceRole) user.workforceRole = client;
}

// ─── Account state → routing ──────────────────────────────────────────────────

/**
 * Whether the rider has finished onboarding. Approval is authoritative: an
 * `ACTIVE` account is by definition past review. Otherwise onboarding counts as
 * complete once the application has actually been submitted.
 */
async function resolveOnboarding(user: {
  _id: unknown;
  status?: string;
  onboarding?: { submittedForReviewAt?: Date | string | null };
}): Promise<{ onboardingCompleted: boolean; submitted: boolean }> {
  if (String(user.status).toUpperCase() === 'ACTIVE') return { onboardingCompleted: true, submitted: true };
  const application = await PickerOnboardingApplication.findOne({ pickerId: user._id }).select('status').lean();
  const riderSubmitted = Boolean(application && application.status !== 'draft');
  const pickerSubmitted = Boolean(user.onboarding?.submittedForReviewAt);
  return { onboardingCompleted: false, submitted: riderSubmitted || pickerSubmitted };
}

function resolveNextScreen(status: string, submitted: boolean): PickerNextScreen {
  // INACTIVE stays on main inside nextScreenForUser: an approved account that
  // has been stood down. A new PENDING account never takes that path.
  return nextScreenForUser({
    status,
    submittedForReviewAt: submitted ? new Date(0) : null,
  });
}

/**
 * Signup/login separation for clients that send `intent` (Picker + Rider email).
 * Omitted intent keeps legacy behaviour for callers that only gate on verify.
 */
function gateExplicitIntent(
  rawIntent: unknown,
  exists: boolean,
  channel: 'phone' | 'email',
): PickerAuthResult | null {
  if (rawIntent == null || String(rawIntent).trim() === '') return null;
  const gate = gateAuthIntent(parseAuthIntent(rawIntent), exists, channel);
  if (!gate) return null;
  return {
    success: false,
    message: gate.message,
    errorCode: gate.errorCode,
    statusCode: gate.errorCode === 'USER_NOT_FOUND' ? 404 : 409,
  };
}

export async function buildAuthUserDto(user: any): Promise<{ user: PickerAuthUserDto; nextScreen: PickerNextScreen }> {
  const { onboardingCompleted, submitted } = await resolveOnboarding(user);
  const status = toApiAccountStatus(user.status);
  return {
    user: {
      id: String(user._id),
      phone: user.phoneIsPlaceholder ? null : user.phone || null,
      email: user.email || null,
      name: user.name || null,
      loginMethod: (user.loginMethod || 'mobile') as PickerAuthUserDto['loginMethod'],
      status,
      onboardingCompleted,
      rejectedReason: status === 'rejected' ? user.rejectedReason || null : null,
      role: pickerDisplayRole(user),
      workforceRole: parseWorkforceRole(user.workforceRole) || null,
    },
    nextScreen: resolveNextScreen(user.status, submitted),
  };
}

// ─── SMS / WhatsApp OTP ───────────────────────────────────────────────────────

function logDevOtp(target: string, channel: string, otp: string): void {
  if (isNonProduction()) {
    logger.info(`[DEV] ${RIDER_APP_NAME} OTP for ${target} (${channel}): ${otp}`);
  }
}

/**
 * WhatsApp is attempted first. A sandbox or unapproved sender must not fail
 * the login when SMS can still deliver the same code.
 */
async function deliverPhoneOtp(phone: string, otp: string, channel: string) {
  const first = await deliverOtpToPhone(phone, otp, channel, OTP_EXPIRE_MINUTES);
  if (first.sent || channel !== 'whatsapp') return first;
  logger.warn('[PickerAuth] WhatsApp OTP was not accepted — trying SMS', {
    phone,
    errorCode: first.errorCode,
    reason: first.message,
  });
  const sms = await deliverOtpToPhone(phone, otp, 'sms', OTP_EXPIRE_MINUTES);
  return sms.sent ? { ...sms, channel: sms.channel || 'sms' } : sms.message ? sms : first;
}

/**
 * `pending` means the provider had not answered before the wait elapsed.
 * The code is already stored, and delivery continues in the background.
 * A settled rejection is a 502 only in production.
 */
export function settleOtpSend(raced: RacedOtpDelivery, channel: string): PickerAuthResult {
  if (!raced.settled || raced.result?.sent) {
    return {
      success: true,
      message: 'OTP sent successfully',
      channel: raced.result?.channel || channel,
      deliveryStatus: raced.settled ? 'sent' : 'pending',
    };
  }

  const message = raced.result?.message || 'Unable to send OTP. Please try again.';
  const errorCode = raced.result?.errorCode || (channel === 'email' ? 'EMAIL_PROVIDER_ERROR' : 'OTP_PROVIDER_ERROR');
  if (isNonProduction()) {
    logger.error(`[PickerAuth] OTP not delivered via ${channel} — ${message} Sign-in can continue from the server log because this is not production.`);
    return {
      success: true,
      message: 'OTP sent successfully',
      channel,
      deliveryStatus: 'failed',
    };
  }

  logger.error('[PickerAuth] OTP delivery failed', { channel, errorCode, reason: message, provider: raced.result?.provider });
  return {
    success: false,
    message,
    errorCode,
    statusCode: 502,
    channel,
    deliveryStatus: 'failed',
  };
}

/**
 * Issue phone OTP using the same SMS/WhatsApp providers as Customer auth.
 * The response does not stay open for the whole provider chain.
 */
export async function sendOtp(phone: unknown, options: { preferredChannel?: string; ip?: string; intent?: string; workforceRole?: WorkforceRole } = {}): Promise<PickerAuthResult> {
  const trimmed = normalizePhone(phone);
  if (!trimmed) {
    return { success: false, message: 'Please provide a valid 10-digit mobile number.', errorCode: 'INVALID_PHONE', statusCode: 400 };
  }

  if (isAppReviewHhdPhone(trimmed)) {
    return {
      success: false,
      message: 'This number signs in on the HSD app.',
      errorCode: 'ACCOUNT_NOT_FOUND',
      statusCode: 404,
    };
  }
  const workforceReviewRole = reviewWorkforceRoleForPhone(trimmed);
  if (workforceReviewRole && options.workforceRole && options.workforceRole !== workforceReviewRole) {
    return {
      success: false,
      message: 'This review number belongs to the other workforce app.',
      errorCode: 'ACCOUNT_NOT_FOUND',
      statusCode: 404,
    };
  }
  const reviewPhone = workforceReviewRole != null;
  if (reviewPhone) {
    try {
      const { ensureAppReviewDemo } = await import('../app-review/app-review.seed');
      await ensureAppReviewDemo();
    } catch (err) {
      logger.error('[PickerAuth] app review demo seed failed', { error: (err as Error).message });
      return {
        success: false,
        message: 'Review sign-in is temporarily unavailable. Please try again.',
        errorCode: 'APP_REVIEW_UNAVAILABLE',
        statusCode: 503,
      };
    }
  }

  const accountQuery = reviewPhone
    ? {
        phone: trimmed,
        isAppReviewDemo: true,
        ...(options.workforceRole ? { workforceRole: options.workforceRole } : {}),
      }
    : { phone: trimmed, isAppReviewDemo: { $ne: true } };
  const gated = gateExplicitIntent(options.intent, Boolean(await PickerUser.exists(accountQuery)), 'phone');
  if (gated) return gated;

  const isWhatsApp = String(options.preferredChannel || 'sms').toLowerCase() === 'whatsapp';
  const channel = isWhatsApp ? 'whatsapp' : 'sms';

  if (reviewPhone && fixedOtpForAppReviewPhone(trimmed)) {
    await storeOtp(trimmed, fixedOtpForAppReviewPhone(trimmed) as string);
    logger.info('[PickerAuth] app review OTP stored without SMS', {
      phoneMasked: `${trimmed.slice(0, 2)}******${trimmed.slice(-2)}`,
      workforceRole: options.workforceRole || null,
    });
    return { success: true, message: 'OTP sent successfully', channel, deliveryStatus: 'sent' };
  }

  const slot = await reserveSendSlot(trimmed);
  if (!slot.allowed) {
    return {
      success: false,
      message: `Too many OTP requests. Please try again in ${Math.ceil(slot.retryAfterSeconds / 60)} minute(s).`,
      errorCode: 'OTP_RATE_LIMITED',
      statusCode: 429,
      retryAfterSeconds: slot.retryAfterSeconds,
    };
  }
  const limited = await guardOtpSend(trimmed, options.ip);
  if (limited) return limited;

  const otp = generateOtp(pickerConfig.otpLength);
  logDevOtp(trimmed, channel, otp);
  // Store before the provider answers. A proxy that times out used to drop the
  // HTTP call (502) after the SMS had already gone out, with no code to verify.
  await storeOtp(trimmed, otp);

  // Pass bare 10 digits — same as Customer. sms.service applies +91 for Twilio.
  const raced = await raceOtpDelivery(
    `${channel.toUpperCase()} OTP`,
    trimmed,
    () => deliverPhoneOtp(trimmed, otp, channel),
  );
  return settleOtpSend(raced, channel);
}

export async function resendOtp(phone: unknown, options: { preferredChannel?: string; ip?: string; intent?: string; workforceRole?: WorkforceRole } = {}): Promise<PickerAuthResult> {
  return sendOtp(phone, options);
}

export async function verifyOtp(
  phone: unknown,
  otp: unknown,
  options: { preferredChannel?: string; storeId?: string; intent?: string; workforceRole?: WorkforceRole; ip?: string; clientApp?: 'picker' | 'rider' } = {},
): Promise<PickerAuthResult> {
  const otpStr = String(otp ?? '').trim();
  if (!otpPattern().test(otpStr)) {
    return { success: false, message: `OTP must be exactly ${pickerConfig.otpLength} numeric digits`, errorCode: 'INCORRECT_OTP', statusCode: 400 };
  }

  const trimmed = normalizePhone(phone);
  if (!trimmed) return { success: false, message: 'Invalid phone number.', errorCode: 'INVALID_PHONE', statusCode: 400 };

  if (isAppReviewHhdPhone(trimmed)) {
    return {
      success: false,
      message: 'This number signs in on the HSD app.',
      errorCode: 'ACCOUNT_NOT_FOUND',
      statusCode: 404,
    };
  }
  const workforceReviewRole = reviewWorkforceRoleForPhone(trimmed);
  if (workforceReviewRole && options.workforceRole && options.workforceRole !== workforceReviewRole) {
    return {
      success: false,
      message: 'This review number belongs to the other workforce app.',
      errorCode: 'ACCOUNT_NOT_FOUND',
      statusCode: 404,
    };
  }
  if (!workforceReviewRole) {
    const limited = await guardOtpVerify(trimmed, options.ip);
    if (limited) return limited;
  }

  const check = await matchOtp(trimmed, otpStr);
  if (!check.ok) {
    if (check.errorCode === 'OTP_RATE_LIMITED') {
      await recordFailedOtpSession(trimmed, options.ip, 'workforce');
      return { success: false, message: 'Too many incorrect attempts. Please request a new code.', errorCode: 'OTP_RATE_LIMITED', statusCode: 429 };
    }
    if (check.errorCode === 'INCORRECT_OTP') {
      return { success: false, message: 'Invalid OTP. Please try again.', errorCode: 'INCORRECT_OTP', statusCode: 400 };
    }
    return { success: false, message: 'Invalid or expired OTP. Please try again.', errorCode: 'OTP_EXPIRED', statusCode: 400 };
  }

  const loginMethod = String(options.preferredChannel || 'sms').toLowerCase() === 'whatsapp' ? 'whatsapp' : 'mobile';
  const reviewPhone = workforceReviewRole != null;
  if (reviewPhone && !options.workforceRole) {
    return {
      success: false,
      message: 'Open the Picker or Rider app to sign in with this review number.',
      errorCode: 'APP_REVIEW_CLIENT_REQUIRED',
      statusCode: 400,
    };
  }
  let user = reviewPhone
    ? await PickerUser.findOne({ phone: trimmed, isAppReviewDemo: true, workforceRole: options.workforceRole })
    : await PickerUser.findOne({ phone: trimmed, isAppReviewDemo: { $ne: true } });
  const isNewUser = !user;

  if (reviewPhone && !user) {
    return { success: false, message: 'No account found for this number.', errorCode: 'ACCOUNT_NOT_FOUND', statusCode: 404 };
  }

  // `intent: 'login'` means the picker tapped "Log in", so an absent account is an
  // error the app surfaces as a Create-Account banner — not a silent signup.
  if (!user && String(options.intent || '').toLowerCase() === 'login') {
    return { success: false, message: 'No account found for this number.', errorCode: 'ACCOUNT_NOT_FOUND', statusCode: 404 };
  }
  if (user && options.clientApp === 'picker' && String(options.intent || '').toLowerCase() === 'signup') {
    return { success: false, message: PHONE_EXISTS_MESSAGE, errorCode: 'PHONE_EXISTS', statusCode: 409 };
  }

  await consumeOtp(trimmed);

  if (!user) {
    user = await PickerUser.create({
      phone: trimmed,
      loginMethod,
      ...(options.workforceRole ? { workforceRole: options.workforceRole } : {}),
    });
    await claimPublicId(PickerUser, user._id, workforcePublicPrefix(user.workforceRole));
  } else {
    user.loginMethod = loginMethod;
    // An email-only account logging in by phone now owns a real number.
    if (user.phoneIsPlaceholder) user.phoneIsPlaceholder = false;
    applyClientWorkforceRole(user, options.workforceRole);
  }

  // Persist the store the picker signed in against (their home store for
  // this session). Used by dispatch batchAssignByStore to scope work.
  if (options.storeId && mongoose.Types.ObjectId.isValid(options.storeId)) {
    user.storeId = new mongoose.Types.ObjectId(options.storeId);
    await saveLoginChanges(user);
  }

  return finalizeLogin(user, isNewUser);
}

// ─── Email OTP ────────────────────────────────────────────────────────────────

/**
 * `PickerUser.phone` is `required` + `unique`, so an email-only signup needs a
 * deterministic filler. It is flagged via `phoneIsPlaceholder` and never returned.
 */
function syntheticPhone(email: string): string {
  const hex = crypto.createHash('md5').update(email).digest('hex');
  const digits = hex.replace(/[a-f]/gi, '').slice(0, 9);
  return `1${digits.padEnd(9, '0')}`;
}

export async function sendOtpEmail(email: unknown, options: { ip?: string; intent?: string } = {}): Promise<PickerAuthResult> {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    return { success: false, message: 'Please enter a valid email address.', errorCode: 'INVALID_EMAIL', statusCode: 400 };
  }

  const gated = gateExplicitIntent(options.intent, Boolean(await PickerUser.exists({ email: normalizedEmail })), 'email');
  if (gated) return gated;

  const identifier = `email|${normalizedEmail}`;
  const slot = await reserveSendSlot(identifier);
  if (!slot.allowed) {
    return {
      success: false,
      message: `Too many OTP requests. Please try again in ${Math.ceil(slot.retryAfterSeconds / 60)} minute(s).`,
      errorCode: 'OTP_RATE_LIMITED',
      statusCode: 429,
      retryAfterSeconds: slot.retryAfterSeconds,
    };
  }

  const limited = await guardOtpSend(identifier, options.ip);
  if (limited) return limited;

  const otp = generateOtp(pickerConfig.otpLength);
  logDevOtp(normalizedEmail, 'email', otp);
  await storeOtp(identifier, otp);

  const raced = await raceOtpDelivery('Email OTP', normalizedEmail, () =>
    deliverOtpToEmail({
      email: normalizedEmail,
      otp,
      expiresInMinutes: OTP_EXPIRE_MINUTES,
      appName: RIDER_APP_NAME,
      from: riderEmailFrom(),
      template: 'rider',
    }),
  );
  return settleOtpSend(raced, 'email');
}

export async function resendOtpEmail(email: unknown, options: { ip?: string; intent?: string } = {}): Promise<PickerAuthResult> {
  return sendOtpEmail(email, options);
}

export async function verifyOtpEmail(
  email: unknown,
  otp: unknown,
  options: { intent?: string; workforceRole?: WorkforceRole; ip?: string; clientApp?: 'picker' | 'rider' } = {},
): Promise<PickerAuthResult> {
  const normalizedEmail = normalizeEmail(email);
  const otpStr = String(otp ?? '').trim();
  if (!normalizedEmail) {
    return { success: false, message: 'Please enter a valid email address.', errorCode: 'INVALID_EMAIL', statusCode: 400 };
  }
  if (!otpPattern().test(otpStr)) {
    return { success: false, message: `OTP must be exactly ${pickerConfig.otpLength} numeric digits`, errorCode: 'INCORRECT_OTP', statusCode: 400 };
  }

  const emailId = `email|${normalizedEmail}`;
  const limited = await guardOtpVerify(emailId, options.ip);
  if (limited) return limited;

  const check = await matchOtp(emailId, otpStr);
  if (!check.ok) {
    if (check.errorCode === 'OTP_RATE_LIMITED') {
      await recordFailedOtpSession(emailId, options.ip, 'workforce');
      return { success: false, message: 'Too many incorrect attempts. Please request a new code.', errorCode: 'OTP_RATE_LIMITED', statusCode: 429 };
    }
    if (check.errorCode === 'INCORRECT_OTP') {
      return { success: false, message: 'Invalid OTP. Please try again.', errorCode: 'INCORRECT_OTP', statusCode: 400 };
    }
    return { success: false, message: 'Invalid or expired OTP. Please try again.', errorCode: 'OTP_EXPIRED', statusCode: 400 };
  }

  let user = await PickerUser.findOne({ email: normalizedEmail });
  const isNewUser = !user;

  if (!user && String(options.intent || '').toLowerCase() === 'login') {
    return { success: false, message: 'No account found for this email.', errorCode: 'ACCOUNT_NOT_FOUND', statusCode: 404 };
  }
  if (user && options.clientApp === 'picker' && String(options.intent || '').toLowerCase() === 'signup') {
    return { success: false, message: EMAIL_EXISTS_MESSAGE, errorCode: 'EMAIL_EXISTS', statusCode: 409 };
  }

  await consumeOtp(`email|${normalizedEmail}`);

  if (!user) {
    user = await PickerUser.create({
      phone: syntheticPhone(normalizedEmail),
      phoneIsPlaceholder: true,
      email: normalizedEmail,
      loginMethod: 'email',
      ...(options.workforceRole ? { workforceRole: options.workforceRole } : {}),
    });
    await claimPublicId(PickerUser, user._id, workforcePublicPrefix(user.workforceRole));
  } else {
    user.loginMethod = 'email';
    if (!user.email) user.email = normalizedEmail;
    applyClientWorkforceRole(user, options.workforceRole);
  }

  return finalizeLogin(user, isNewUser);
}

// ─── Shared login tail ────────────────────────────────────────────────────────

/**
 * Issues the session and routing hint, refusing suspended accounts up front
 * rather than handing out a token that `authenticatePicker` rejects on the next call.
 */
async function finalizeLogin(user: any, isNewUser: boolean): Promise<PickerAuthResult> {
  if (String(user.status).toUpperCase() === 'SUSPENDED') {
    await saveLoginChanges(user);
    return { success: false, message: 'Your account has been suspended. Please contact support.', errorCode: 'ACCOUNT_SUSPENDED', statusCode: 403 };
  }

  const { token, expiresAt } = await issueSession(user);
  const { user: dto, nextScreen } = await buildAuthUserDto(user);
  const onboardingStatus = dto.onboardingCompleted ? 'ONBOARDING_COMPLETED' : 'ONBOARDING_REQUIRED';
  return { success: true, message: 'OTP verified', token, expiresAt, isNewUser, user: dto, nextScreen, onboardingStatus };
}

// ─── Session lifecycle ────────────────────────────────────────────────────────

/**
 * Clears `sessionToken`, which invalidates every outstanding JWT for the rider
 * because `authenticatePicker` compares the token's `sid` against it.
 */
export async function logout(pickerId: string): Promise<{ loggedOut: boolean; workSessionOpen: boolean }> {
  const work = await activeWorkSession(pickerId);
  if (work) {
    // Logging out of the app is not a checkout: the shift, attendance and
    // on-duty status stay exactly as they are until the picker checks out or
    // the backend auto-checks them out at shift end.
    await PickerUser.updateOne({ _id: pickerId }, { $set: { sessionToken: null, sessionStartedAt: null, lastSeenAt: new Date() } });
    PickerActionLog.create({
      userId: new mongoose.Types.ObjectId(pickerId),
      action: 'APP_LOGOUT_DURING_SHIFT',
      entityType: 'session',
      details: { workSessionSince: work.since },
    }).catch(() => undefined);
    return { loggedOut: true, workSessionOpen: true };
  }
  await PickerUser.updateOne(
    { _id: pickerId },
    { $set: { sessionToken: null, sessionStartedAt: null, isOnline: false, onlineSince: null } },
  );
  emitOpsUpdate('darkstore', { event: 'workforce_offline' });
  emitOpsUpdate('riders', { event: 'workforce_offline' });
  return { loggedOut: true, workSessionOpen: false };
}

export async function refreshSession(pickerId: string): Promise<PickerAuthResult> {
  const user = await PickerUser.findById(pickerId);
  if (!user) return { success: false, message: 'User not found.', errorCode: 'AUTH_TOKEN_INVALID', statusCode: 401 };

  if (String(user.status).toUpperCase() === 'SUSPENDED') {
    return { success: false, message: 'Your account has been suspended. Please contact support.', errorCode: 'ACCOUNT_SUSPENDED', statusCode: 403 };
  }

  const { token, expiresAt } = await issueSession(user);
  const { user: dto, nextScreen } = await buildAuthUserDto(user);
  const onboardingStatus = dto.onboardingCompleted ? 'ONBOARDING_COMPLETED' : 'ONBOARDING_REQUIRED';
  return { success: true, message: 'Token refreshed', token, expiresAt, user: dto, nextScreen, onboardingStatus };
}

export { buildToken, normalizePhone, normalizeEmail, JWT_SECRET as PICKER_JWT_SECRET, parseWorkforceRole };
