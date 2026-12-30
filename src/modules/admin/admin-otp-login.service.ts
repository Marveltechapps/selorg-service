/**
 * Dashboard sign-in with a one-time code sent to the mobile number on the admin's profile.
 * Unknown numbers get a decoy challenge that can never verify, so the response never reveals
 * whether a number is registered. Codes are stored hashed and expire on their own.
 */
import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../utils/AppError';
import { appConfig } from '../../config/env';
import { logger } from '../../utils/logger';
import { deliverOtpToPhone, type OtpDeliveryResult } from '../../services/otpDelivery.service';
import { getOtpHashSecret } from '../../utils/otpHashSecret';
import { recordAuditLog } from '../../services/audit.service';
import { AdminDirectoryUser } from './admin-directory.model';
import { DashboardLoginUser } from './admin-login.model';
import { issueAdminSession, type AdminLoginResult } from './admin-auth.service';

export const OTP_TTL_SECONDS = 5 * 60;
export const RESEND_COOLDOWN_SECONDS = 30;
const MAX_SENDS_PER_CHALLENGE = 5;
const MAX_VERIFY_ATTEMPTS = 5;
const PHONE_WINDOW_MS = 15 * 60 * 1000;
const MAX_CHALLENGES_PER_PHONE = 5;

interface IAdminLoginOtp {
  challengeId: string;
  loginId: mongoose.Types.ObjectId | null;
  phoneKey: string;
  maskedPhone: string;
  otpHash: string;
  expiresAt: Date;
  attempts: number;
  sends: number;
  lastSentAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

const otpSchema = new Schema<IAdminLoginOtp>(
  {
    challengeId: { type: String, required: true, unique: true, index: true },
    loginId: { type: Schema.Types.ObjectId, ref: 'DashboardLoginUser', default: null },
    phoneKey: { type: String, required: true, index: true },
    maskedPhone: { type: String, default: '' },
    otpHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    sends: { type: Number, default: 1 },
    lastSentAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
/** Rows outlive the code by a day so the per-number send limit and audits can still see them. */
otpSchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

export const AdminLoginOtp =
  (mongoose.models.AdminLoginOtp as mongoose.Model<IAdminLoginOtp>) ||
  mongoose.model<IAdminLoginOtp>('AdminLoginOtp', otpSchema, 'admin_login_otps');

const mobile = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=[6-9]\d{9}$)/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number'));
const challengeId = z.string().regex(/^[a-f0-9]{48}$/, 'This code request is invalid. Request a new code.');

export const sendOtpSchema = z.object({ phone: mobile }).strict();
export const resendOtpSchema = z.object({ challengeId }).strict();
export const ADMIN_OTP_LENGTH = 4;

export function generateAdminOtp(): string {
  const min = 10 ** (ADMIN_OTP_LENGTH - 1);
  return String(crypto.randomInt(min, 10 ** ADMIN_OTP_LENGTH));
}

/** Fixed code for the configured dashboard test number, otherwise null. Always null in production. */
export function pickAdminTestOtp(digits: string): string | null {
  const { allowAdminTestOtp, adminTestMobile, adminTestOtp } = appConfig.otp;
  if (!allowAdminTestOtp || adminTestMobile.length !== 10 || !/^\d{4}$/.test(adminTestOtp)) return null;
  return digits === adminTestMobile ? adminTestOtp : null;
}

export const verifyOtpSchema = z
  .object({ challengeId, otp: z.string().trim().regex(/^\d{4}$/, 'Enter the 4-digit code') })
  .strict();

export interface OtpChallengeView {
  challengeId: string;
  maskedPhone: string;
  expiresInSeconds: number;
  resendInSeconds: number;
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

export type Deliver = (digits: string, otp: string) => Promise<OtpDeliveryResult>;
const smsDeliver: Deliver = (digits, otp) => deliverOtpToPhone(digits, otp, 'sms', OTP_TTL_SECONDS / 60);

function secret(): string {
  return getOtpHashSecret();
}

export function hashOtp(challenge: string, otp: string): string {
  return crypto.createHmac('sha256', secret()).update(`${challenge}|${otp}`).digest('hex');
}

function phoneKeyOf(digits: string): string {
  return crypto.createHmac('sha256', secret()).update(`admin-login|${digits}`).digest('hex');
}

function maskPhone(digits: string): string {
  return `+91 ••••• •${digits.slice(-4)}`;
}

function last10(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

/** The active dashboard login whose profile carries this number; null when none or ambiguous. */
async function findLoginByPhone(digits: string) {
  const people = await AdminDirectoryUser.find({ status: 'active', 'metadata.phone': { $exists: true, $ne: '' } })
    .select('email metadata.phone')
    .lean();
  const matches = people.filter((p) => last10((p.metadata as { phone?: unknown } | undefined)?.phone) === digits);
  if (matches.length !== 1) {
    if (matches.length > 1) logger.warn('[admin-otp] number is on more than one admin profile', { count: matches.length });
    return null;
  }
  return DashboardLoginUser.findOne({ email: String(matches[0]!.email).toLowerCase() }).select('_id email').lean();
}

function view(row: IAdminLoginOtp, now = Date.now()): OtpChallengeView {
  return {
    challengeId: row.challengeId,
    maskedPhone: row.maskedPhone,
    expiresInSeconds: Math.max(0, Math.round((row.expiresAt.getTime() - now) / 1000)),
    resendInSeconds: Math.max(0, Math.ceil((row.lastSentAt.getTime() + RESEND_COOLDOWN_SECONDS * 1000 - now) / 1000)),
  };
}

async function deliverOrFail(deliver: Deliver, digits: string, otp: string): Promise<void> {
  if (pickAdminTestOtp(digits)) return;
  const result = await deliver(digits, otp);
  if (result.sent) return;
  const notConfigured = !result.errorCode && !result.provider;
  if (notConfigured && process.env.NODE_ENV !== 'production') {
    logger.warn('[admin-otp] SMS is not configured; the code is in the server log for local sign-in only');
    return;
  }
  throw new AppError('We could not send the code right now. Try again in a minute or sign in with your password.', 502, 'OTP_DELIVERY_FAILED');
}

function audit(action: string, meta: RequestMeta, details: Record<string, unknown>, userId?: string | null) {
  return recordAuditLog({
    module: 'auth',
    action,
    severity: action.endsWith('failure') ? 'warning' : 'info',
    userId: userId || undefined,
    details,
    ipAddress: meta.ip,
    userAgent: meta.userAgent,
  }).catch(() => undefined);
}

export async function sendLoginOtp(
  input: z.infer<typeof sendOtpSchema>,
  meta: RequestMeta,
  deliver: Deliver = smsDeliver,
): Promise<OtpChallengeView> {
  const digits = input.phone;
  const phoneKey = phoneKeyOf(digits);
  const recent = await AdminLoginOtp.countDocuments({ phoneKey, createdAt: { $gte: new Date(Date.now() - PHONE_WINDOW_MS) } });
  if (recent >= MAX_CHALLENGES_PER_PHONE) {
    throw new AppError('Too many codes requested for this number. Wait 15 minutes or sign in with your password.', 429, 'OTP_RATE_LIMITED');
  }

  const login = await findLoginByPhone(digits);
  const challenge = crypto.randomBytes(24).toString('hex');
  const otp = pickAdminTestOtp(digits) || generateAdminOtp();
  const now = new Date();
  const row = await AdminLoginOtp.create({
    challengeId: challenge,
    loginId: login?._id ?? null,
    phoneKey,
    maskedPhone: maskPhone(digits),
    otpHash: login ? hashOtp(challenge, otp) : hashOtp(challenge, crypto.randomBytes(16).toString('hex')),
    expiresAt: new Date(now.getTime() + OTP_TTL_SECONDS * 1000),
    lastSentAt: now,
  });

  if (login) {
    try {
      await deliverOrFail(deliver, digits, otp);
    } catch (err) {
      await AdminLoginOtp.deleteOne({ _id: (row as unknown as { _id: mongoose.Types.ObjectId })._id });
      throw err;
    }
  }
  await audit('login_otp_sent', meta, { phone: row.maskedPhone, registered: Boolean(login) }, login ? String(login._id) : null);
  return view(row);
}

async function openChallenge(id: string) {
  const row = await AdminLoginOtp.findOne({ challengeId: id, consumedAt: null });
  if (!row) throw new AppError('This code has expired. Request a new code.', 400, 'OTP_EXPIRED');
  return row;
}

export async function resendLoginOtp(
  input: z.infer<typeof resendOtpSchema>,
  meta: RequestMeta,
  deliver: Deliver = smsDeliver,
): Promise<OtpChallengeView> {
  const row = await openChallenge(input.challengeId);
  const wait = view(row).resendInSeconds;
  if (wait > 0) throw new AppError(`You can resend the code in ${wait}s.`, 429, 'OTP_RESEND_TOO_SOON', { retryAfterSeconds: wait });
  if (row.sends >= MAX_SENDS_PER_CHALLENGE) {
    throw new AppError('Too many resends. Go back and request a new code.', 429, 'OTP_RESEND_LIMIT');
  }

  const now = new Date();
  const login = row.loginId ? await DashboardLoginUser.findById(row.loginId).select('email').lean() : null;
  const digits = login ? await phoneOfLogin(String(login.email)) : '';
  const otp = pickAdminTestOtp(digits) || generateAdminOtp();
  const updated = await AdminLoginOtp.findOneAndUpdate(
    { _id: (row as unknown as { _id: mongoose.Types.ObjectId })._id, sends: row.sends, consumedAt: null },
    {
      $set: {
        otpHash: digits ? hashOtp(row.challengeId, otp) : hashOtp(row.challengeId, crypto.randomBytes(16).toString('hex')),
        expiresAt: new Date(now.getTime() + OTP_TTL_SECONDS * 1000),
        lastSentAt: now,
        attempts: 0,
      },
      $inc: { sends: 1 },
    },
    { new: true },
  );
  if (!updated) throw AppError.conflict('A new code was just sent. Use the latest code.', 'OTP_CHANGED');
  if (digits) await deliverOrFail(deliver, digits, otp);
  await audit('login_otp_resent', meta, { phone: row.maskedPhone, sends: updated.sends }, login ? String(row.loginId) : null);
  return view(updated);
}

async function phoneOfLogin(email: string): Promise<string> {
  const person = await AdminDirectoryUser.findOne({ email: email.toLowerCase(), status: 'active' }).select('metadata.phone').lean();
  return last10((person?.metadata as { phone?: unknown } | undefined)?.phone);
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export async function verifyLoginOtp(input: z.infer<typeof verifyOtpSchema>, meta: RequestMeta): Promise<AdminLoginResult> {
  const row = await openChallenge(input.challengeId);
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new AppError('This code has expired. Tap Resend to get a new one.', 400, 'OTP_EXPIRED');
  }
  if (row.attempts >= MAX_VERIFY_ATTEMPTS) {
    throw new AppError('Too many wrong codes. Tap Resend to get a new one.', 429, 'OTP_ATTEMPTS_EXCEEDED');
  }

  if (!row.loginId || !sameHash(row.otpHash, hashOtp(row.challengeId, input.otp))) {
    const after = await AdminLoginOtp.findOneAndUpdate(
      { _id: (row as unknown as { _id: mongoose.Types.ObjectId })._id },
      { $inc: { attempts: 1 } },
      { new: true },
    );
    const left = Math.max(0, MAX_VERIFY_ATTEMPTS - (after?.attempts ?? MAX_VERIFY_ATTEMPTS));
    await audit('login_failure', meta, { method: 'otp', phone: row.maskedPhone, attemptsLeft: left });
    throw new AppError(
      left > 0 ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Incorrect code. Tap Resend to get a new one.',
      400,
      'OTP_INVALID',
    );
  }

  const consumed = await AdminLoginOtp.findOneAndUpdate(
    { _id: (row as unknown as { _id: mongoose.Types.ObjectId })._id, consumedAt: null },
    { $set: { consumedAt: new Date() } },
  );
  if (!consumed) throw new AppError('This code was already used. Request a new code.', 400, 'OTP_EXPIRED');

  const login = await DashboardLoginUser.findById(row.loginId);
  if (!login) throw AppError.unauthorized('This account no longer exists.', 'AUTH_ACCOUNT_REMOVED');
  const session = await issueAdminSession(login);
  await audit('login_success', meta, { method: 'otp', email: login.email, role: login.role }, String(login._id));
  return session;
}
