import crypto from 'crypto';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { PickerUser, PickerOtp } from './picker.models';
import { sendOtpSms } from '../../services/sms.service';

const JWT_SECRET = process.env.JWT_SECRET || 'picker-app-secret-change-in-production';
const OTP_EXPIRE_MINUTES = parseInt(process.env.OTP_EXPIRE_MINUTES || '5', 10);
const OTP_DEV_MODE = process.env.OTP_DEV_MODE === 'true' || process.env.NODE_ENV !== 'production';

const TEST_PHONES: Record<string, string> = { '9698790921': '8790' };

function normalizePhone(phone: unknown): string | null {
  const raw = String(phone ?? '').replace(/\D/g, '');
  let digits = raw;
  if (raw.length === 12 && raw.startsWith('91')) digits = raw.slice(2);
  else if (raw.length === 11 && raw.startsWith('0')) digits = raw.slice(1);
  else if (raw.length > 10) digits = raw.slice(-10);
  if (digits.length !== 10 || /^0+$/.test(digits)) return null;
  return digits;
}

function generateOTP(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function normalizeEmail(email: unknown): string | null {
  const s = String(email ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

async function storeOtp(identifier: string, otp: string): Promise<void> {
  const expiresAt = new Date(Date.now() + OTP_EXPIRE_MINUTES * 60000);
  await PickerOtp.findOneAndUpdate(
    { identifier },
    { identifier, otp, expiresAt, attempts: 0, verified: false },
    { upsert: true, new: true },
  );
}

async function checkOtp(identifier: string, otp: string): Promise<boolean> {
  const record = await PickerOtp.findOne({ identifier, verified: false, expiresAt: { $gt: new Date() } });
  if (!record) return false;
  record.attempts += 1;
  if (record.attempts > 5) { await record.save(); return false; }
  if (record.otp !== String(otp).trim()) { await record.save(); return false; }
  record.verified = true;
  await record.save();
  return true;
}

function buildToken(user: { _id: unknown; sessionToken?: string | null }): string {
  const sessionToken = crypto.randomUUID();
  return jwt.sign({ sub: String(user._id), userId: String(user._id), id: String(user._id), sid: sessionToken }, JWT_SECRET, { expiresIn: '7d' });
}

// ─── SMS OTP (Phone / WhatsApp) ───────────────────────────────────────────────

export async function sendOtp(phone: unknown, options: { preferredChannel?: string } = {}) {
  const trimmed = normalizePhone(phone);
  if (!trimmed) return { success: false, message: 'Please provide a valid 10-digit mobile number.', errorCode: 'INVALID_PHONE' };

  const isWhatsApp = String(options.preferredChannel || 'sms').toLowerCase() === 'whatsapp';
  const testOtp = TEST_PHONES[trimmed];
  const otp = testOtp || generateOTP();

  if (OTP_DEV_MODE || testOtp) {
    await storeOtp(trimmed, otp);
    return { success: true, message: 'OTP sent successfully', channel: isWhatsApp ? 'whatsapp' : 'sms', otp };
  }

  try {
    const result = await sendOtpSms(`+91${trimmed}`, otp, OTP_EXPIRE_MINUTES);
    if (!result.sent) return { success: false, message: 'Failed to send OTP. Please try again.', errorCode: 'SMS_GATEWAY_ERROR' };
  } catch {
    return { success: false, message: 'Failed to send OTP. Please try again.', errorCode: 'SMS_GATEWAY_ERROR' };
  }

  await storeOtp(trimmed, otp);
  return { success: true, message: 'OTP sent successfully', channel: isWhatsApp ? 'whatsapp' : 'sms' };
}

export async function resendOtp(phone: unknown, options: { preferredChannel?: string } = {}) {
  return sendOtp(phone, options);
}

export async function verifyOtp(phone: unknown, otp: unknown, options: { preferredChannel?: string; storeId?: string } = {}) {
  if (phone == null || otp == null) return { success: false, message: 'Phone and OTP are required' };
  const otpStr = String(otp).trim();
  if (!/^\d{4}$/.test(otpStr)) return { success: false, message: 'OTP must be exactly 4 numeric digits', errorCode: 'INCORRECT_OTP' };

  const trimmed = normalizePhone(phone);
  if (!trimmed) return { success: false, message: 'Invalid phone number.', errorCode: 'INVALID_PHONE' };

  const isValid = await checkOtp(trimmed, otpStr);
  if (!isValid) return { success: false, message: 'Invalid or expired OTP. Please try again.', errorCode: 'OTP_EXPIRED' };

  let user = await PickerUser.findOne({ phone: trimmed });
  const isNewUser = !user;
  const loginMethod = String(options.preferredChannel || 'sms').toLowerCase() === 'whatsapp' ? 'whatsapp' : 'mobile';

  if (!user) {
    user = await PickerUser.create({ phone: trimmed, loginMethod });
  } else {
    user.loginMethod = loginMethod;
    await user.save();
  }

  // Persist the store the picker signed in against (their home store for
  // this session). Used by dispatch batchAssignByStore to scope work.
  if (options.storeId && mongoose.Types.ObjectId.isValid(options.storeId)) {
    user.storeId = new mongoose.Types.ObjectId(options.storeId);
    await user.save();
  }

  const sessionToken = crypto.randomUUID();
  user.sessionToken = sessionToken;
  await user.save();

  const token = jwt.sign({ sub: String(user._id), userId: String(user._id), sid: sessionToken }, JWT_SECRET, { expiresIn: '7d' });

  return { success: true, message: 'OTP verified', token, isNewUser, user: { phone: user.phone, id: String(user._id), email: user.email || null, loginMethod: user.loginMethod || loginMethod, storeId: user.storeId ? String(user.storeId) : null } };
}

// ─── Email OTP ────────────────────────────────────────────────────────────────

function syntheticPhone(email: string): string {
  const hex = crypto.createHash('md5').update(email).digest('hex');
  const digits = hex.replace(/[a-f]/gi, '').slice(0, 9);
  return `1${digits.padEnd(9, '0')}`;
}

export async function sendOtpEmail(email: unknown) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return { success: false, message: 'Please enter a valid email address.', errorCode: 'INVALID_PHONE' };
  const otp = generateOTP();
  if (OTP_DEV_MODE) {
    await storeOtp(`email|${normalizedEmail}`, otp);
    return { success: true, message: 'OTP sent successfully', channel: 'email', otp };
  }
  await storeOtp(`email|${normalizedEmail}`, otp);
  return { success: true, message: 'OTP sent successfully', channel: 'email' };
}

export async function resendOtpEmail(email: unknown) {
  return sendOtpEmail(email);
}

export async function verifyOtpEmail(email: unknown, otp: unknown) {
  const normalizedEmail = normalizeEmail(email);
  const otpStr = String(otp ?? '').trim();
  if (!normalizedEmail) return { success: false, message: 'Please enter a valid email address.', errorCode: 'INVALID_PHONE' };
  if (!/^\d{4}$/.test(otpStr)) return { success: false, message: 'OTP must be exactly 4 numeric digits', errorCode: 'INCORRECT_OTP' };

  const isValid = await checkOtp(`email|${normalizedEmail}`, otpStr);
  if (!isValid) return { success: false, message: 'Invalid or expired OTP. Please try again.', errorCode: 'OTP_EXPIRED' };

  let user = await PickerUser.findOne({ email: normalizedEmail });
  const isNewUser = !user;
  if (!user) {
    user = await PickerUser.create({ phone: syntheticPhone(normalizedEmail), email: normalizedEmail, loginMethod: 'email' });
  } else {
    user.loginMethod = 'email';
    if (!user.email) user.email = normalizedEmail;
  }

  const sessionToken = crypto.randomUUID();
  user.sessionToken = sessionToken;
  await user.save();

  const token = jwt.sign({ sub: String(user._id), userId: String(user._id), sid: sessionToken }, JWT_SECRET, { expiresIn: '7d' });
  return { success: true, message: 'OTP verified', token, isNewUser, user: { phone: user.phone, email: user.email, id: String(user._id), loginMethod: 'email' } };
}

export { buildToken };
