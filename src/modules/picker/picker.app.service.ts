import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  PickerUser, PickerDocument, PickerWorkLocation, PickerShift, PickerShiftAssignment,
  PickerAttendance, PickerWallet, PickerTransaction, PickerWithdrawalRequest,
  PickerBankAccount, PickerDevice, PickerNotification, PickerTrainingVideo,
  PickerIssue, PickerSlaConfig, pickerDisplayRole,
} from './picker.models';
import { PickerOnboardingApplication } from './picker.rider.models';
import { HHDOrder, HHDCompletedOrder, HHDUser } from '../hhd/hhd.models';
import { Order } from '../orders/order.model';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { AppError } from '../../utils/AppError';
import { claimPublicId, needsSequentialPublicId, workforcePublicPrefix } from '../../utils/publicUserId';
import { pickerConfig } from './picker.config';
import { loadPickerPayPolicy, otPayForMinutes } from './picker.pay';
import { sendOtpSms } from '../../services/sms.service';
import { storePickerUpload } from './picker.upload.service';
import { parseBase64Image } from './picker.upload';
import { ocrKycNumber } from './picker.ocr';
import * as shiftService from './picker.shift.service';
import * as supportService from './picker.support.service';
import * as pickerService from './picker.service';
import { bankGapReason, isUsableBankAccount, loadPickerBankAccounts } from './picker.eligibility';
import { generateApplicationId } from './picker.profile.service';
import {
  rupees, haversineKm, hasCoords, timeRangeDisplay, formatHhMm, dateDisplay,
  monthLabel, hoursMinutesDisplay, elapsedClock, relativeTimeAgo, formatPhoneDisplay,
  memberSinceDisplay, parseYearMonth, maskAccountNumber, bankLabel, maskDocumentNumber,
  titleCase, hubDayStart, hubDayEnd, hubDateKey, hubMonthBounds, durationDisplay, relativeDateTimeDisplay,
} from './picker.format';

/**
 * Workforce picker-app contract layer. Shapes responses for Selorg PickerApp V1.3
 * without replacing rider-app DTOs used by `/profile` and other rider routes.
 */

const AADHAAR_RE = /^\d{12}$/;
const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const UPI_RE = /^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/;
const PINCODE_RE = /^\d{6}$/;
const NOTIFICATION_STYLE: Record<string, { icon: string; color: string; bg: string }> = {
  approval: { icon: 'check', color: '#1E8E43', bg: '#EAF5EC' },
  payout: { icon: 'wallet', color: '#0E8F8A', bg: '#E0F2F0' },
  incentive: { icon: 'zap', color: '#E8A317', bg: '#FCF2DC' },
  shift: { icon: 'cal', color: '#1E8E43', bg: '#EAF5EC' },
  device: { icon: 'phoneDevice', color: '#0E8F8A', bg: '#E0F2F0' },
  system: { icon: 'bell', color: '#5E6E63', bg: '#EFF3EE' },
};

export type AppOnboardingState = 'ONBOARDING' | 'ACTIVE' | 'REJECTED' | 'BLOCKED' | 'SUSPENDED' | 'DOCS_REQUIRED';

function oid(id: string) {
  return new mongoose.Types.ObjectId(id);
}

function initialsFromName(name?: string | null): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function firstName(name?: string | null): string | null {
  if (!name) return null;
  return name.trim().split(/\s+/)[0] || null;
}

function normalizeGender(value?: string | null): 'male' | 'female' | 'other' | undefined {
  if (!value) return undefined;
  const g = String(value).trim().toLowerCase();
  if (g === 'male' || g === 'female' || g === 'other') return g;
  throw AppError.validation('gender must be Male, Female or Other', [{ field: 'gender', message: 'Must be Male, Female or Other' }]);
}

function genderDisplay(value?: string | null): string | null {
  return titleCase(value);
}

function normalizeLocationType(value?: string | null): 'warehouse' | 'darkstore' {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'warehouse' || v === 'darkstore') return v;
  throw AppError.badRequest('locationType must be warehouse or darkstore');
}

function mapAccountStatus(status?: string | null): AppOnboardingState {
  switch (String(status || '').toUpperCase()) {
    case 'ACTIVE': return 'ACTIVE';
    case 'REJECTED': return 'REJECTED';
    case 'SUSPENDED': return 'SUSPENDED';
    case 'BLOCKED':
    case 'INACTIVE':
    case 'DELETION_PENDING': return 'BLOCKED';
    case 'DOCS_REQUIRED': return 'DOCS_REQUIRED';
    default: return 'ONBOARDING';
  }
}

function mapPickerStatus(status?: string | null): string {
  const s = String(status || 'PENDING').toUpperCase();
  if (s === 'INACTIVE') return 'BLOCKED';
  if (s === 'DELETION_PENDING') return 'DELETION_PENDING';
  return s;
}

function dobString(d?: Date | string | null): string | null {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function parseDob(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw AppError.validation('dob must be YYYY-MM-DD', [{ field: 'dob', message: 'Must be YYYY-MM-DD' }]);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const age = (Date.now() - date.getTime()) / (365.25 * 24 * 3600 * 1000);
  if (age < 18) throw AppError.validation('Must be at least 18 years old', [{ field: 'dob', message: 'Must be at least 18 years old' }]);
  return date;
}

function tenDigitPhone(value?: string | null): string | undefined {
  if (value == null || value === '') return undefined;
  const digits = String(value).replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) throw AppError.validation('Must be a 10-digit phone number', [{ field: 'phone', message: 'Must be a 10-digit phone number' }]);
  return digits;
}

function parseHhMmToMinutes(hhmm?: string | null): number | null {
  if (!hhmm) return null;
  const match = /^(\d{1,2}):(\d{2})/.exec(String(hhmm).trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function hubMinutesNow(date = new Date()): number {
  const shifted = new Date(date.getTime() + 330 * 60000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

export function readCoords(body?: Record<string, unknown> | null): { latitude: number; longitude: number } | undefined {
  if (!body) return undefined;
  const nested = body.location as { latitude?: number; longitude?: number } | undefined;
  const lat = Number(nested?.latitude ?? body.latitude ?? body.lat);
  const lng = Number(nested?.longitude ?? body.longitude ?? body.lng);
  if (!hasCoords(lat, lng)) return undefined;
  return { latitude: lat, longitude: lng };
}

async function resolveHub(warehouseKey?: string | null) {
  if (!warehouseKey) return null;
  return PickerWorkLocation.findOne({ warehouseKey }).lean() as Promise<{
    warehouseKey: string; name: string; address?: string;
    coordinates?: { latitude?: number; longitude?: number }; geofenceRadius?: number;
  } | null>;
}

async function getOrCreateWallet(userId: string) {
  const id = oid(userId);
  let wallet = await PickerWallet.findOne({ userId: id });
  if (!wallet) wallet = await PickerWallet.create({ userId: id });
  return wallet;
}

function nextPayDate(from = new Date()): Date {
  const day = pickerConfig.payoutDayOfMonth;
  const shifted = new Date(from.getTime() + 330 * 60000);
  let y = shifted.getUTCFullYear();
  let m = shifted.getUTCMonth();
  if (shifted.getUTCDate() >= day) m += 1;
  if (m > 11) { m = 0; y += 1; }
  return new Date(Date.UTC(y, m, day) - 330 * 60000);
}

function scheduledMinutes(shift?: { startTime?: string; endTime?: string } | null): number {
  const start = parseHhMmToMinutes(shift?.startTime);
  const end = parseHhMmToMinutes(shift?.endTime);
  if (start == null || end == null) return pickerConfig.defaultShiftMinutes;
  return end > start ? end - start : end + 24 * 60 - start;
}

// ─── Profile ──────────────────────────────────────────────────────────────────

export async function getAppProfile(pickerId: string) {
  const user = await PickerUser.findById(pickerId).lean() as any;
  if (!user) throw AppError.notFound('User');
  const publicPrefix = workforcePublicPrefix(user.workforceRole);
  if (needsSequentialPublicId(publicPrefix, user.uniqueId)) {
    user.uniqueId = await claimPublicId(PickerUser, user._id, publicPrefix);
  }
  const hub = await resolveHub(user.currentLocationId);

  // For PENDING riders, check if their onboarding application is docs_required
  // so the app shows the correct banner instead of "under review".
  let effectiveStatus = mapPickerStatus(user.status);
  if (effectiveStatus === 'PENDING') {
    const app = await PickerOnboardingApplication.findOne({ pickerId: user._id }).select('status').lean() as any;
    if (app?.status === 'docs_required') effectiveStatus = 'docs_required';
  }

  const employeeId = String(user.employment?.employeeId || '').trim() || null;
  return {
    id: user.uniqueId,
    uniqueId: user.uniqueId,
    employeeId,
    name: user.name || null,
    phone: user.phoneIsPlaceholder ? null : formatPhoneDisplay(user.phone),
    email: user.email || null,
    status: effectiveStatus,
    memberSince: user.createdAt ? memberSinceDisplay(new Date(user.createdAt)) : null,
    hub: hub?.name || null,
    role: pickerDisplayRole(user),
    workforceRole: user.workforceRole === 'picker' || user.workforceRole === 'rider' ? user.workforceRole : null,
    photoUri: user.photoUri || null,
    loginMethod: user.loginMethod || null,
    dob: dobString(user.dob),
    gender: genderDisplay(user.gender),
    altPhone: user.altPhone || null,
    address: user.address || null,
    city: user.city || null,
    pincode: user.pincode || null,
    emergencyContact: {
      name: user.emergencyContact?.name || null,
      phone: user.emergencyContact?.phone || null,
      relation: user.emergencyContact?.relation || null,
    },
    upiId: user.upiId || null,
    upiPayoutVerificationStatus: user.upiPayoutVerificationStatus || 'none',
    upiPayoutRejectionReason: user.upiPayoutRejectionReason || null,
    upiPayoutSubmittedAt: user.upiPayoutSubmittedAt ? new Date(user.upiPayoutSubmittedAt).toISOString() : null,
  };
}

const PROFILE_ALLOWED = new Set([
  'name', 'dob', 'gender', 'email', 'phone', 'altPhone', 'address', 'city', 'pincode',
  'emgName', 'emgPhone', 'emgRel', 'photoUri', 'photoUrl', 'age', 'locationType',
  'upiId', 'upiName', 'upi',
]);

export async function updateAppProfile(pickerId: string, body: Record<string, unknown>) {
  const unknown = Object.keys(body || {}).filter((k) => !PROFILE_ALLOWED.has(k));
  if (unknown.length) throw AppError.badRequest(`Unknown field: ${unknown[0]}`);

  const user = await PickerUser.findById(pickerId);
  if (!user) throw AppError.notFound('User');

  const updates: Record<string, unknown> = {};
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name || name.length > 100) throw AppError.validation('Invalid name', [{ field: 'name', message: '1–100 characters' }]);
    updates.name = name;
  }
  if (body.email !== undefined) {
    const email = String(body.email).trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw AppError.validation('Invalid email', [{ field: 'email', message: 'Enter a valid email address' }]);
    }
    if (email) {
      const clash = await PickerUser.findOne({ email, _id: { $ne: user._id } }).select('_id').lean();
      if (clash) throw AppError.conflict('That email is already registered.', 'EMAIL_IN_USE');
    }
    updates.email = email || null;
  }
  if (body.phone !== undefined && String(body.phone).trim()) {
    const phone = tenDigitPhone(String(body.phone));
    if (!phone || !/^[6-9]\d{9}$/.test(phone)) {
      throw AppError.validation('Enter a valid 10-digit mobile number', [{ field: 'phone', message: 'Enter a valid 10-digit mobile number' }]);
    }
    const current = String(user.phone || '').replace(/\D/g, '').slice(-10);
    const loginLocked = !user.phoneIsPlaceholder && (user.loginMethod === 'mobile' || user.loginMethod === 'whatsapp');
    if (loginLocked && phone !== current) {
      throw AppError.validation('Phone number cannot be changed', [{ field: 'phone', message: 'This number is locked to your login' }]);
    }
    if (!loginLocked && phone !== current) {
      const clash = await PickerUser.findOne({ phone, _id: { $ne: user._id } }).select('_id').lean();
      if (clash) throw AppError.conflict('That phone number is already registered.', 'PHONE_IN_USE');
      updates.phone = phone;
      updates.phoneIsPlaceholder = false;
    }
  }
  if (body.dob !== undefined) {
    const dob = parseDob(String(body.dob));
    updates.dob = dob;
    updates.age = Math.floor((Date.now() - dob.getTime()) / (365.25 * 24 * 3600 * 1000));
  }
  if (body.gender !== undefined) updates.gender = normalizeGender(String(body.gender));
  if (body.altPhone !== undefined) {
    const alt = tenDigitPhone(String(body.altPhone));
    if (alt && !user.phoneIsPlaceholder && alt === String(user.phone).replace(/\D/g, '').slice(-10)) {
      throw AppError.validation('Alternate phone must differ from the login phone', [{ field: 'altPhone', message: 'Must differ from your login phone' }]);
    }
    updates.altPhone = alt || null;
  }
  if (body.address !== undefined) updates.address = String(body.address).slice(0, 250);
  if (body.city !== undefined) updates.city = String(body.city).slice(0, 100);
  if (body.pincode !== undefined) {
    const pin = String(body.pincode).trim();
    if (pin && !PINCODE_RE.test(pin)) throw AppError.validation('Invalid pincode', [{ field: 'pincode', message: 'Must be 6 digits' }]);
    updates.pincode = pin || null;
  }
  if (body.photoUri !== undefined || body.photoUrl !== undefined) {
    updates.photoUri = body.photoUri || body.photoUrl;
  }
  if (body.locationType !== undefined) updates.locationType = normalizeLocationType(String(body.locationType));

  const emg: Record<string, unknown> = { ...(user.emergencyContact || {}) };
  let emgTouched = false;
  if (body.emgName !== undefined) { emg.name = String(body.emgName).slice(0, 100); emgTouched = true; }
  if (body.emgPhone !== undefined) { emg.phone = tenDigitPhone(String(body.emgPhone)) || null; emgTouched = true; }
  if (body.emgRel !== undefined) {
    const rel = String(body.emgRel);
    if (!['Spouse', 'Parent', 'Sibling', 'Friend'].includes(rel)) {
      throw AppError.validation('Invalid relation', [{ field: 'emgRel', message: 'Must be Spouse, Parent, Sibling or Friend' }]);
    }
    emg.relation = rel;
    emgTouched = true;
  }
  if (emgTouched) updates.emergencyContact = emg;

  await PickerUser.updateOne({ _id: user._id }, { $set: updates });
  await markOnboardingStep(pickerId, 1);
  return getAppProfile(pickerId);
}

export async function getProfileOverview(pickerId: string) {
  const [profile, device, bank, docs, user] = await Promise.all([
    getAppProfile(pickerId),
    PickerDevice.findOne({ assignedTo: oid(pickerId), status: 'assigned' }).lean() as Promise<any>,
    PickerBankAccount.findOne({ userId: oid(pickerId), isPrimary: true }).lean() as Promise<any>
      || PickerBankAccount.findOne({ userId: oid(pickerId) }).lean() as Promise<any>,
    PickerDocument.find({ userId: oid(pickerId), supersededBy: null }).lean() as Promise<any[]>,
    PickerUser.findById(pickerId).select('trainingProgress trainingCompleted').lean() as Promise<any>,
  ]);
  const primaryBank = Array.isArray(bank) ? bank[0] : bank;
  const videos = await PickerTrainingVideo.find({ isActive: true }).select('videoId').lean() as Array<{ videoId: string }>;
  const progress = (user?.trainingProgress || {}) as Record<string, number>;
  const done = videos.filter((v) => (progress[v.videoId] || 0) >= 100).length;
  const verified = docs.filter((d) => d.status === 'approved').map((d) => d.type);
  const docLabel = verified.length
    ? `${verified.map((t) => (t === 'aadhar' || t === 'aadhaar' ? 'Aadhaar' : String(t).toUpperCase())).join(', ')} · verified`
    : null;

  return {
    profile: { id: profile.id, name: profile.name, status: profile.status, hub: profile.hub, role: profile.role },
    menu: {
      device: device ? `${device.deviceId} · Assigned` : null,
      personalInfo: 'Phone, address & emergency',
      workHistory: 'Attendance & shift records',
      documents: docLabel,
      bank: primaryBank ? bankLabel(primaryBank.bankName, primaryBank.accountNumber) : null,
      payouts: 'Earnings & payment history',
      training: videos.length ? `${done} of ${videos.length} modules complete` : null,
      support: 'Help, FAQs & notifications',
    },
  };
}

export async function setLocationType(pickerId: string, locationType: string) {
  const normalized = normalizeLocationType(locationType);
  await PickerUser.findByIdAndUpdate(pickerId, { locationType: normalized });
  await markOnboardingStep(pickerId, 2);
  return { locationType: normalized };
}

export async function setUpi(pickerId: string, upiRaw?: string) {
  const upi = String(upiRaw || '').trim();
  if (!UPI_RE.test(upi)) throw AppError.badRequest('Enter a valid UPI ID');
  const user = await PickerUser.findByIdAndUpdate(
    pickerId,
    {
      upiId: upi,
      upiPayoutVerificationStatus: 'pending',
      upiPayoutRejectionReason: '',
      upiPayoutSubmittedAt: new Date(),
      upiPayoutReviewedAt: null,
      upiPayoutReviewedBy: null,
    },
    { new: true },
  ).lean() as any;
  if (!user) throw AppError.notFound('User');
  return {
    upiId: user.upiId,
    upiName: user.upiName || null,
    upiPayoutVerificationStatus: user.upiPayoutVerificationStatus,
    upiPayoutRejectionReason: user.upiPayoutRejectionReason || null,
    upiPayoutSubmittedAt: user.upiPayoutSubmittedAt ? new Date(user.upiPayoutSubmittedAt).toISOString() : null,
  };
}

// ─── Onboarding state ─────────────────────────────────────────────────────────

async function markOnboardingStep(pickerId: string, step: number) {
  const user = await PickerUser.findById(pickerId).select('onboarding').lean() as any;
  const completed: number[] = Array.from(new Set([...(user?.onboarding?.completedSteps || []), step])).sort((a, b) => a - b);
  const currentStep = Math.min(8, Math.max(step + 1, user?.onboarding?.currentStep || 1));
  await PickerUser.updateOne({ _id: oid(pickerId) }, {
    $set: { 'onboarding.completedSteps': completed, 'onboarding.currentStep': currentStep },
  });
}

type VerificationTone = 'Done' | 'Verifying' | 'Pending';

function verificationItem(key: string, label: string, tone: VerificationTone) {
  return { key, label, status: tone, done: tone === 'Done' };
}

function findIdentityDoc(docs: any[], types: string[]) {
  const wanted = new Set(types.map((t) => t.toLowerCase()));
  return docs.find((d) => wanted.has(String(d.type || '').toLowerCase()));
}

function kycTone(doc?: any): VerificationTone {
  if (!doc) return 'Pending';
  const s = String(doc.status || '').toLowerCase();
  if (s === 'approved') return 'Done';
  if (s === 'rejected') return 'Pending';
  return 'Verifying';
}

function combineKycTone(aadhaar: VerificationTone, pan: VerificationTone): VerificationTone {
  if (aadhaar === 'Done' && pan === 'Done') return 'Done';
  if (aadhaar === 'Pending' && pan === 'Pending') return 'Pending';
  return 'Verifying';
}

function faceTone(faceStatus?: string | null, submitted?: boolean, hasImage?: boolean): VerificationTone {
  const f = String(faceStatus || '').toLowerCase();
  if (f === 'verified' || f === 'overridden_approved') return 'Done';
  if (submitted || hasImage) return 'Verifying';
  return 'Pending';
}

function approvalTone(accountState: AppOnboardingState, submitted?: boolean): VerificationTone {
  if (accountState === 'ACTIVE') return 'Done';
  if (submitted) return 'Pending';
  return 'Pending';
}

/**
 * Auto-activates a picker who submitted for review once the short review
 * window has elapsed. Status polling from the app is the trigger, so the
 * under-review screen can animate under review → pending → successful.
 */
export async function autoApproveSubmittedPicker(pickerId: string): Promise<boolean> {
  const delayMs = pickerConfig.autoApproveAfterMs;
  if (delayMs < 0) return false;

  const user = await PickerUser.findById(pickerId);
  if (!user) return false;
  if (String(user.status || '').toUpperCase() !== 'PENDING') return false;

  const submittedAt = user.onboarding?.submittedForReviewAt;
  if (!submittedAt) return false;
  if (Date.now() - new Date(submittedAt).getTime() < delayMs) return false;

  const { gaps } = await evaluatePickerSubmission(pickerId);
  if (gaps.length > 0) return false;

  const now = new Date();
  user.status = 'ACTIVE';
  user.approvedAt = now;
  user.faceVerificationStatus = 'verified';
  await user.save();

  await Promise.all([
    PickerDocument.updateMany(
      { userId: oid(pickerId), supersededBy: null, status: 'pending' },
      { $set: { status: 'approved' } },
    ),
    PickerOnboardingApplication.updateOne(
      { pickerId: oid(pickerId), status: 'under_review' },
      { $set: { status: 'approved', reviewedAt: now } },
    ),
  ]);
  return true;
}

export async function getAppOnboardingState(pickerId: string) {
  await autoApproveSubmittedPicker(pickerId);
  const user = await PickerUser.findById(pickerId).lean() as any;
  if (!user) throw AppError.notFound('Picker');
  const state = mapAccountStatus(user.status);
  const accountStatus = mapPickerStatus(user.status);
  const completedSteps: number[] = user.onboarding?.completedSteps || [];
  const submittedForReviewAt = user.onboarding?.submittedForReviewAt
    ? new Date(user.onboarding.submittedForReviewAt).toISOString()
    : null;

  const [docs, bankAccounts, device] = await Promise.all([
    PickerDocument.find({ userId: oid(pickerId), supersededBy: null })
      .select('type status url documentNumber')
      .lean() as Promise<any[]>,
    loadPickerBankAccounts(pickerId),
    PickerDevice.findOne({ assignedTo: oid(pickerId), status: 'assigned' }).select('_id deviceId').lean() as Promise<any>,
  ]);

  const aadhaar = findIdentityDoc(docs, ['aadhar', 'aadhaar']);
  const pan = findIdentityDoc(docs, ['pan']);
  const documentsSubmitted = Boolean(
    aadhaar || pan || docs.length > 0 || completedSteps.includes(6),
  );
  const submitted = Boolean(submittedForReviewAt);
  const verification = [
    verificationItem('documents', 'Documents submitted', documentsSubmitted ? 'Done' : 'Pending'),
    verificationItem('kyc', 'Aadhaar & PAN KYC', combineKycTone(kycTone(aadhaar), kycTone(pan))),
    verificationItem('face', 'Face verification', faceTone(user.faceVerificationStatus, submitted, Boolean(user.faceImageUrl))),
    verificationItem('approval', 'Manager approval', approvalTone(state, submitted)),
  ];

  const bankDetailsComplete = bankAccounts.some(isUsableBankAccount);
  const deviceCollected = Boolean(device || user.activeDeviceId);
  // The HHD is collected from inside the app (Home device card), so it never gates entry.
  let nextAction: 'bank_details' | 'enter_app' | null = null;
  if (state === 'ACTIVE') nextAction = bankDetailsComplete ? 'enter_app' : 'bank_details';

  const rejectionReason = user.rejectedReason || null;
  const restricted = state === 'REJECTED' || state === 'BLOCKED' || state === 'SUSPENDED';

  return {
    state,
    accountStatus,
    step: user.onboarding?.currentStep || 1,
    completedSteps,
    submittedForReviewAt,
    rejectionReason,
    statusMessage: restricted ? rejectionReason : null,
    verification,
    nextAction,
    bankDetailsComplete,
    deviceCollected,
    canReapply: false,
    requiredItems: state === 'DOCS_REQUIRED' ? (user.infoRequest?.items ?? []) : undefined,
    infoRequestMessage: state === 'DOCS_REQUIRED' ? (user.infoRequest?.message ?? null) : undefined,
  };
}

// ─── Work locations / shifts / training view models ───────────────────────────

export async function listWorkLocationCards(params: { type?: string; lat?: number; lng?: number }) {
  const query: Record<string, unknown> = { isActive: true };
  if (params.type) query.type = String(params.type).toLowerCase();
  const locations = await PickerWorkLocation.find(query).lean() as any[];
  const origin = hasCoords(params.lat, params.lng);
  return locations.map((loc) => {
    const lat = loc.coordinates?.latitude;
    const lng = loc.coordinates?.longitude;
    let distance: string | null = null;
    if (origin && hasCoords(lat, lng)) {
      const km = haversineKm(params.lat as number, params.lng as number, lat, lng);
      distance = `${(Math.round(km * 10) / 10).toFixed(1)} km`;
    }
    const address = loc.address || '';
    return {
      id: loc.warehouseKey || String(loc._id),
      title: loc.name,
      sub: [distance, address].filter(Boolean).join(' · ') || loc.name,
      name: loc.name,
      address: loc.address || null,
      type: loc.type,
    };
  });
}

export async function listAvailableShiftCards(pickerId: string, query: { warehouseKey?: string; date?: string } = {}) {
  const slots = await shiftService.listAvailableShifts(pickerId, query);
  return slots.map((s) => ({
    ...s,
    title: `${s.label} · ${s.timeDisplay}`,
    sub: `${s.remainingSlots} slot${s.remainingSlots === 1 ? '' : 's'} open`,
    isBookedByMe: Boolean(s.booked),
  }));
}

export async function listTrainingModules(warehouseKey?: string) {
  const videos = await pickerService.listTrainingVideos(warehouseKey) as any[];
  return videos.map((v) => ({
    videoId: v.videoId,
    url: v.url,
    name: v.title,
    dur: v.durationSeconds != null ? `${Math.max(1, Math.round(v.durationSeconds / 60))} min` : (durationDisplay(v.durationSeconds) || ''),
    title: v.title,
    thumbnailUrl: v.thumbnailUrl || null,
    durationSeconds: v.durationSeconds ?? null,
  }));
}

export async function getTrainingUserProgress(pickerId: string) {
  const [user, videos] = await Promise.all([
    PickerUser.findById(pickerId).select('trainingProgress').lean() as Promise<any>,
    PickerTrainingVideo.find({ isActive: true }).select('videoId').lean() as Promise<Array<{ videoId: string }>>,
  ]);
  if (!user) throw AppError.notFound('User');
  const progress = (user.trainingProgress || {}) as Record<string, number>;
  const completed = Object.keys(progress).filter((k) => (progress[k] || 0) >= 100);
  return { completed, total: videos.length, progress };
}

// ─── Documents / uploads / face ───────────────────────────────────────────────

function normalizeDocType(type?: string): string {
  const t = String(type || '').toLowerCase();
  if (t === 'aadhaar' || t === 'aadhar') return 'aadhar';
  if (t === 'pan' || t === 'dl' || t === 'rc' || t === 'ins' || t === 'photo' || t === 'other') return t;
  return t || 'other';
}

function validateDocNumber(type: string, number?: string) {
  if (!number) return;
  if (type === 'aadhar' && !AADHAAR_RE.test(number)) {
    throw AppError.validation('Aadhaar must be 12 digits', [{ field: 'aadhaar', message: 'Aadhaar must be 12 digits' }]);
  }
  if (type === 'pan' && !PAN_RE.test(number.toUpperCase())) {
    throw AppError.validation('Enter a valid PAN', [{ field: 'pan', message: 'PAN must match ABCDE1234F' }]);
  }
}

async function upsertIdentityDoc(pickerId: string, type: string, number?: string, url?: string, fileName?: string) {
  validateDocNumber(type, number);
  const userId = oid(pickerId);
  const existing = await PickerDocument.findOne({ userId, type, supersededBy: null });
  if (existing?.status === 'approved' && !number && !url) return existing;
  const created = await PickerDocument.create({
    userId,
    type,
    url: url || existing?.url || '',
    documentNumber: number ? number.toUpperCase() : existing?.documentNumber,
    fileName: fileName || existing?.fileName,
    status: 'pending',
  });
  if (existing) {
    existing.supersededBy = created._id as mongoose.Types.ObjectId;
    existing.supersededAt = new Date();
    await existing.save();
  }
  return created;
}

function toDocResponse(doc: any) {
  return {
    id: String(doc._id),
    type: doc.type === 'aadhar' ? 'aadhaar' : doc.type,
    number: maskDocumentNumber(doc.documentNumber),
    url: doc.url || null,
    fileName: doc.fileName || null,
    status: doc.status,
    rejectionReason: doc.rejectionReason || null,
    createdAt: new Date(doc.createdAt).toISOString(),
  };
}

export async function uploadWorkforceDocument(pickerId: string, body: Record<string, unknown>, file?: Express.Multer.File) {
  const results: any[] = [];

  if (body.aadhaar || body.pan || body.aadhaarUrl || body.panUrl) {
    if (body.aadhaar || body.aadhaarUrl) {
      results.push(await upsertIdentityDoc(
        pickerId,
        'aadhar',
        body.aadhaar ? String(body.aadhaar) : undefined,
        body.aadhaarUrl ? String(body.aadhaarUrl) : undefined,
        body.aadhaarFileName ? String(body.aadhaarFileName) : undefined,
      ));
    }
    if (body.pan || body.panUrl) {
      results.push(await upsertIdentityDoc(
        pickerId,
        'pan',
        body.pan ? String(body.pan).toUpperCase() : undefined,
        body.panUrl ? String(body.panUrl) : undefined,
        body.panFileName ? String(body.panFileName) : undefined,
      ));
    }
    await markOnboardingStep(pickerId, 6);
    return results.length === 1 ? toDocResponse(results[0]) : { ok: true, documents: results.map(toDocResponse) };
  }

  const type = normalizeDocType(String(body.type || ''));
  if (!type) throw AppError.badRequest('type is required');
  let url = body.url ? String(body.url) : undefined;
  let fileName = body.fileName ? String(body.fileName) : undefined;
  if (file) {
    const stored = await storePickerUpload(file, pickerId, 'kyc');
    url = stored.url;
    fileName = fileName || stored.fileName;
  }
  const number = body.number ? String(body.number) : undefined;
  if (!url && !number) throw AppError.badRequest('A file or document number is required');
  const doc = await upsertIdentityDoc(pickerId, type, number, url, fileName);
  await markOnboardingStep(pickerId, 6);
  return toDocResponse(doc);
}

export async function listDocumentItems(pickerId: string) {
  const docs = await PickerDocument.find({ userId: oid(pickerId), supersededBy: null }).sort({ createdAt: -1 }).lean() as any[];
  const byType = new Map<string, any>();
  for (const d of docs) if (!byType.has(d.type)) byType.set(d.type, d);
  const ordered = ['aadhar', 'pan', ...Array.from(byType.keys()).filter((t) => t !== 'aadhar' && t !== 'pan')];
  return ordered.filter((t) => byType.has(t)).map((t) => {
    const d = byType.get(t);
    const name = t === 'aadhar' ? 'Aadhaar card' : t === 'pan' ? 'PAN card' : String(t).toUpperCase();
    return {
      id: t === 'aadhar' ? 'aadhaar' : String(d._id),
      name,
      num: maskDocumentNumber(d.documentNumber) || '',
      verified: d.status === 'approved',
      pending: d.status === 'pending',
      status: d.status,
      rejectionReason: d.rejectionReason || null,
    };
  });
}

export async function uploadGenericFile(
  pickerId: string,
  file: Express.Multer.File | undefined,
  body?: { purpose?: string; base64?: string; fileName?: string; mimeType?: string; ocrType?: string },
) {
  const purposeRaw = String(body?.purpose || 'kyc').toLowerCase();
  const purpose = purposeRaw === 'document' ? 'kyc' : purposeRaw;
  if (!['kyc', 'face', 'avatar', 'device'].includes(purpose)) {
    throw AppError.badRequest('purpose must be kyc, face, avatar or device');
  }

  let upload = file;
  if (!upload?.buffer?.length && body?.base64) {
    const parsed = parseBase64Image(String(body.base64));
    upload = {
      fieldname: 'file',
      originalname: String(body.fileName || `${purpose}.jpg`),
      encoding: '7bit',
      mimetype: String(body.mimeType || parsed.mimeType),
      size: parsed.buffer.length,
      buffer: parsed.buffer,
      destination: '',
      filename: '',
      path: '',
    } as Express.Multer.File;
  }
  if (!upload?.buffer?.length) throw AppError.badRequest('A file is required');

  const stored = await storePickerUpload(upload, pickerId, purpose as 'kyc' | 'face' | 'avatar' | 'device');
  if (purpose === 'avatar') {
    await PickerUser.findByIdAndUpdate(pickerId, { photoUri: stored.url });
  }

  let ocrNumber: string | null = null;
  const ocrType = String(body?.ocrType || '').toLowerCase();
  if (ocrType === 'aadhaar' || ocrType === 'pan') {
    const ocr = await ocrKycNumber(upload.buffer, ocrType);
    ocrNumber = ocr.number;
  }

  return { ...stored, ocrNumber };
}

export async function submitFaceVerification(pickerId: string, imageUrl?: string) {
  const user = await PickerUser.findById(pickerId);
  if (!user) throw AppError.notFound('User');
  if (user.onboarding?.submittedForReviewAt && user.status === 'PENDING') {
    throw AppError.conflict('Your application is already under review.', 'ALREADY_SUBMITTED');
  }
  const now = new Date();
  user.faceVerificationStatus = 'pending';
  if (imageUrl) user.faceImageUrl = imageUrl;
  user.onboarding = {
    currentStep: user.onboarding?.currentStep || 7,
    completedSteps: Array.from(new Set([...(user.onboarding?.completedSteps || []), 7])),
    submittedForReviewAt: now,
  };
  await user.save();
  return {
    faceVerificationStatus: user.faceVerificationStatus,
    submittedForReviewAt: now.toISOString(),
    state: mapAccountStatus(user.status),
  };
}

// ─── Picker application submit ────────────────────────────────────────────────

/** Picker app wizard sections (Profile → Work → KYC → Face → Bank), all required before review. */
export type PickerSubmitStep = 'profile' | 'work' | 'kyc' | 'face' | 'bank';

/** Wizard step number the app opens to fix each section. */
const PICKER_SUBMIT_WIZARD_STEP: Record<PickerSubmitStep, number> = { profile: 1, work: 3, kyc: 6, face: 7, bank: 8 };

export interface PickerSubmitGap {
  step: PickerSubmitStep;
  wizardStep: number;
  reason: string;
}

const REJECTED_FACE = new Set(['rejected', 'overridden_rejected']);

function identityDocGap(doc: any, label: string): string | null {
  if (!doc) return `Upload your ${label} card.`;
  if (String(doc.status || '').toLowerCase() === 'rejected') {
    return doc.rejectionReason ? `${label} was rejected: ${doc.rejectionReason}` : `${label} was rejected. Upload it again.`;
  }
  if (!doc.url) return `Upload your ${label} card image.`;
  if (!doc.documentNumber) return `Enter your ${label} number.`;
  return null;
}

/** Picker submission requirements, evaluated from stored data only. */
export async function evaluatePickerSubmission(pickerId: string): Promise<{ user: any; gaps: PickerSubmitGap[] }> {
  const [user, docs, bankAccounts] = await Promise.all([
    PickerUser.findById(pickerId).lean() as Promise<any>,
    PickerDocument.find({ userId: oid(pickerId), supersededBy: null })
      .select('type status url documentNumber rejectionReason')
      .lean() as Promise<any[]>,
    loadPickerBankAccounts(pickerId),
  ]);
  if (!user) throw AppError.notFound('Picker');

  const gaps: PickerSubmitGap[] = [];
  const add = (step: PickerSubmitStep, reason: string) => gaps.push({ step, wizardStep: PICKER_SUBMIT_WIZARD_STEP[step], reason });

  if (!String(user.name || '').trim() || !user.dob) add('profile', 'Complete your profile details.');
  if (!user.currentLocationId) add('work', 'Select your work location.');

  const kycReason = identityDocGap(findIdentityDoc(docs, ['aadhar', 'aadhaar']), 'Aadhaar')
    || identityDocGap(findIdentityDoc(docs, ['pan']), 'PAN');
  if (kycReason) add('kyc', kycReason);

  if (!user.faceImageUrl) add('face', 'Complete face verification.');
  else if (REJECTED_FACE.has(String(user.faceVerificationStatus || '').toLowerCase())) {
    add('face', 'Face verification failed. Please capture your face again.');
  }

  const bankReason = bankGapReason(bankAccounts);
  if (bankReason) add('bank', bankReason);

  return { user, gaps };
}

/**
 * Admin-side guard: a picker can only be activated when every submission
 * requirement (including bank details) is met. Rider accounts keep their own
 * checklist and are not evaluated here.
 */
export async function assertPickerApprovable(pickerId: string): Promise<void> {
  if (!mongoose.isValidObjectId(pickerId)) return;
  const role = await PickerUser.findById(pickerId).select('workforceRole').lean() as any;
  if (!role || String(role.workforceRole || '').toLowerCase() === 'rider') return;
  const { gaps } = await evaluatePickerSubmission(pickerId);
  if (gaps.length > 0) {
    throw new AppError(
      `Picker onboarding is incomplete: ${gaps.map((g) => g.reason).join(' ')}`,
      409,
      'ONBOARDING_INCOMPLETE',
      gaps,
    );
  }
}

/**
 * Formal Picker application submit (`POST /onboarding/submit` from the Picker
 * app). Validates the Picker wizard's own requirements, opens the review
 * application and returns the Picker onboarding state.
 */
export async function submitPickerOnboarding(
  pickerId: string,
  input: { acceptedTermsVersion?: string; acceptedPrivacyVersion?: string } = {},
) {
  const { user, gaps } = await evaluatePickerSubmission(pickerId);
  if (String(user.status || '').toUpperCase() === 'ACTIVE') {
    throw AppError.conflict('Your account is already approved.', 'ALREADY_APPROVED');
  }

  const existing = await PickerOnboardingApplication.findOne({ pickerId: oid(pickerId) });
  if (existing && existing.status === 'under_review') {
    throw AppError.conflict('Your application is already under review.', 'ALREADY_SUBMITTED');
  }

  if (gaps.length > 0) {
    throw new AppError(gaps[0].reason, 400, 'ONBOARDING_INCOMPLETE', gaps);
  }

  const now = new Date();
  const stepsAtSubmission = { profile: true, work: true, kyc: true, face: true, bank: true };
  if (existing) {
    existing.status = 'under_review';
    existing.submittedAt = now;
    existing.hubKey = user.currentLocationId;
    existing.stepsAtSubmission = stepsAtSubmission;
    existing.reviewedAt = undefined;
    existing.rejectionReason = undefined;
    if (input.acceptedTermsVersion) existing.acceptedTermsVersion = input.acceptedTermsVersion;
    if (input.acceptedPrivacyVersion) existing.acceptedPrivacyVersion = input.acceptedPrivacyVersion;
    await existing.save();
  } else {
    await PickerOnboardingApplication.create({
      applicationId: await generateApplicationId(),
      pickerId: oid(pickerId),
      status: 'under_review',
      hubKey: user.currentLocationId,
      submittedAt: now,
      stepsAtSubmission,
      acceptedTermsVersion: input.acceptedTermsVersion,
      acceptedPrivacyVersion: input.acceptedPrivacyVersion,
    });
  }

  const completedSteps = Array.from(new Set([...(user.onboarding?.completedSteps || []), 7])).sort((a, b) => a - b);
  await PickerUser.updateOne({ _id: oid(pickerId) }, {
    $set: {
      'onboarding.completedSteps': completedSteps,
      'onboarding.currentStep': Math.max(7, user.onboarding?.currentStep || 1),
      'onboarding.submittedForReviewAt': now,
      ...(input.acceptedTermsVersion ? { acceptedTermsVersion: input.acceptedTermsVersion } : {}),
      ...(input.acceptedPrivacyVersion ? { acceptedPrivacyVersion: input.acceptedPrivacyVersion } : {}),
    },
  });

  return getAppOnboardingState(pickerId);
}

// ─── Manager OTP / devices ────────────────────────────────────────────────────

export async function requestManagerOtp(pickerId: string) {
  const user = await PickerUser.findById(pickerId);
  if (!user) throw AppError.notFound('User');
  const otp = String(crypto.randomInt(0, 10 ** pickerConfig.otpLength)).padStart(pickerConfig.otpLength, '0');
  user.locationOtp = otp;
  user.locationOtpExpiresAt = new Date(Date.now() + 5 * 60 * 1000);
  user.locationOtpAttempts = 0;
  user.locationOtpForLocationId = user.currentLocationId || null;
  await user.save();

  const managerPhone = process.env.PICKER_MANAGER_PHONE;
  const dest = (managerPhone || (!user.phoneIsPlaceholder ? user.phone : '') || '').replace(/\D/g, '').slice(-10);
  if (dest.length === 10) {
    await sendOtpSms(`+91${dest}`, otp, 5);
  }
  return { sent: true };
}

export async function verifyManagerOtp(pickerId: string, otpRaw?: string) {
  const otp = String(otpRaw || '').trim();
  if (!/^\d{4}$/.test(otp)) throw AppError.badRequest('Enter a valid 4-digit OTP');
  const user = await PickerUser.findById(pickerId);
  if (!user) throw AppError.notFound('User');
  if (!user.locationOtp || !user.locationOtpExpiresAt) throw AppError.badRequest('No OTP has been requested');
  if (user.locationOtpExpiresAt.getTime() < Date.now()) {
    throw AppError.badRequest('OTP has expired. Please request a new one.');
  }
  const attempts = (user.locationOtpAttempts || 0) + 1;
  user.locationOtpAttempts = attempts;
  if (attempts > pickerConfig.otpMaxVerifyAttempts) {
    await user.save();
    throw AppError.badRequest('Too many attempts. Please request a new OTP.');
  }
  if (user.locationOtp !== otp) {
    await user.save();
    throw AppError.badRequest('Invalid OTP. Please try again.');
  }
  user.locationOtp = undefined;
  user.locationOtpExpiresAt = undefined;
  user.locationOtpAttempts = 0;
  await user.save();
  return { verified: true };
}

export async function confirmDeviceCollection(pickerId: string, deviceIdRaw?: string) {
  const user = await PickerUser.findById(pickerId);
  if (!user) throw AppError.notFound('User');
  let device = deviceIdRaw
    ? await PickerDevice.findOne({ deviceId: deviceIdRaw })
    : await PickerDevice.findOne({ assignedTo: oid(pickerId), status: 'assigned' });
  if (!device) {
    device = await PickerDevice.findOne({
      status: 'available',
      ...(user.currentLocationId ? { warehouseKey: user.currentLocationId } : {}),
    });
  }
  if (!device) {
    device = await PickerDevice.create({
      deviceId: `HHD-${String(user._id).slice(-4).toUpperCase()}`,
      type: 'HHD',
      deviceModel: 'Zebra TC21',
      assignedTo: user._id,
      status: 'assigned',
      assignedAt: new Date(),
      warehouseKey: user.currentLocationId,
    });
  } else {
    device.assignedTo = user._id as mongoose.Types.ObjectId;
    device.status = 'assigned';
    device.assignedAt = new Date();
    await device.save();
  }
  user.activeDeviceId = device.deviceId;
  await user.save();
  await markOnboardingStep(pickerId, 8);
  return { acknowledged: true, deviceId: device.deviceId };
}

export async function returnAssignedDevice(
  pickerId: string,
  body: { deviceId?: string; notes?: string } = {},
) {
  const user = await PickerUser.findById(pickerId);
  if (!user) throw AppError.notFound('User');

  const deviceIdRaw = body?.deviceId ? String(body.deviceId).trim() : '';
  const device = deviceIdRaw
    ? await PickerDevice.findOne({ deviceId: deviceIdRaw, assignedTo: oid(pickerId) })
    : await PickerDevice.findOne({
      assignedTo: oid(pickerId),
      status: { $in: ['assigned', 'maintenance'] },
    });
  if (!device) throw AppError.notFound('Assigned device');

  await PickerDevice.updateOne(
    { _id: device._id },
    {
      $set: {
        status: 'available',
        ...(body?.notes ? { notes: String(body.notes).slice(0, 500) } : {}),
      },
      $unset: { assignedTo: 1, assignedAt: 1 },
    },
  );

  if (user.activeDeviceId === device.deviceId) {
    await PickerUser.updateOne({ _id: user._id }, { $unset: { activeDeviceId: 1 } });
  }
  return { returned: true, deviceId: device.deviceId };
}

export async function getAssignedDeviceView(pickerId: string) {
  const user = await PickerUser.findById(pickerId).select('activeDeviceId currentLocationId batteryLevel lastSeenAt').lean() as any;
  const device = await PickerDevice.findOne({
    $or: [
      { assignedTo: oid(pickerId), status: 'assigned' },
      ...(user?.activeDeviceId ? [{ deviceId: user.activeDeviceId }] : []),
    ],
  }).lean() as any;

  if (!device) return { device: null, rows: [] };

  const hub = await resolveHub(device.warehouseKey || user?.currentLocationId);
  const battery = device.battery ?? user?.batteryLevel ?? null;
  const lastSyncedAt = device.lastSyncedAt || user?.lastSeenAt;
  const assignedOn = device.assignedAt || device.updatedAt || device.createdAt;

  return {
    device: {
      id: device.deviceId,
      model: device.deviceModel || 'Handheld',
      status: device.status === 'assigned' ? 'Active' : 'Inactive',
      battery,
      lastSynced: lastSyncedAt ? relativeTimeAgo(new Date(lastSyncedAt)) : null,
    },
    rows: [
      { k: 'Model', v: device.deviceModel || '—' },
      { k: 'Serial', v: device.deviceId },
      { k: 'Assigned on', v: assignedOn ? dateDisplay(new Date(assignedOn)) : '—' },
      { k: 'Hub', v: hub?.name || '—' },
    ],
  };
}

export async function reportIssue(pickerId: string, body: Record<string, unknown>) {
  const reason = String(body.reason || body.description || '').trim();
  const type = String(body.type || 'device').toLowerCase();
  if (!reason) throw AppError.badRequest('Select an issue to report.');
  const allowed = ['device', 'app', 'shift', 'payout', 'other'];
  const issueType = (allowed.includes(type) ? type : 'other') as 'device' | 'app' | 'shift' | 'payout' | 'other';

  const assigned = await PickerDevice.findOne({ assignedTo: oid(pickerId), status: 'assigned' }).lean() as any;
  const deviceId = String(body.deviceId || assigned?.deviceId || '');

  const ticket = await supportService.createSupportTicket(pickerId, {
    subject: `Picker ${issueType} issue: ${reason.slice(0, 80)}`,
    message: String(body.description || reason),
    category: issueType === 'payout' ? 'payment' : issueType === 'app' ? 'app' : 'other',
  });

  const issue = await PickerIssue.create({
    userId: oid(pickerId),
    type: issueType,
    reason,
    description: body.description ? String(body.description).slice(0, 1000) : undefined,
    deviceId: deviceId || undefined,
    status: 'open',
    ticketId: ticket.ticketNumber || ticket.id,
  });

  if (issueType === 'device' && assigned) {
    await PickerDevice.updateOne({ _id: assigned._id }, { status: 'maintenance' });
  }

  return {
    id: String(issue._id),
    type: issue.type,
    status: issue.status,
    ticketId: issue.ticketId || null,
    createdAt: issue.createdAt.toISOString(),
  };
}

// ─── Shift readiness / start / end ────────────────────────────────────────────

export async function getShiftReadiness(
  pickerId: string,
  coords?: { latitude: number; longitude: number },
  accuracyM?: number,
  shiftId?: string,
) {
  const now = new Date();
  const user = await PickerUser.findById(pickerId).select('currentLocationId').lean() as any;
  const assignment = shiftId && mongoose.isValidObjectId(shiftId)
    ? await PickerShiftAssignment.findOne({
      userId: oid(pickerId), shiftId: oid(shiftId), status: { $in: ['STARTED', 'ASSIGNED'] },
    }).populate('shiftId').exec()
    : await resolveTodaysAssignment(pickerId, now);
  const warehouseKey = (assignment as any)?.warehouseKey || (assignment as any)?.shiftId?.warehouseKey || user?.currentLocationId;
  const hub = await resolveHub(warehouseKey);
  const geofenceM = hub?.geofenceRadius || pickerConfig.geofenceMeters;
  const blockers: string[] = [];
  if (!assignment) blockers.push('You have no shift scheduled today.');

  const shift = (assignment as any)?.shiftId;
  const window = shift && typeof shift === 'object' ? shiftService.shiftStartWindow(shift, now) : null;
  const opensAt = window?.opensAt ?? null;
  if ((assignment as any)?.status === 'ASSIGNED' && window) {
    if (opensAt && now < opensAt) {
      blockers.push(`${shift.name || 'Your shift'} starts at ${formatHhMm(shift.startTime)}. You can start it from ${relativeDateTimeDisplay(opensAt, now)}.`);
    } else if (window.endAt && now >= window.endAt) {
      blockers.push('This shift has already ended.');
    }
  }
  if (!coords) blockers.push('Location is required to start a shift.');

  let distanceM: number | null = null;
  let onSite = false;
  if (coords && hub && hasCoords(hub.coordinates?.latitude, hub.coordinates?.longitude)) {
    distanceM = Math.round(haversineKm(coords.latitude, coords.longitude, hub.coordinates!.latitude!, hub.coordinates!.longitude!) * 1000);
    onSite = distanceM <= geofenceM;
    if (!onSite) blockers.push(`You are ${distanceM} m from ${hub.name}. Move within ${geofenceM} m.`);
  }

  return {
    ready: blockers.length === 0 && onSite,
    accuracyM: accuracyM ?? 0,
    onSite,
    distanceM,
    geofenceM,
    hub: hub?.name || null,
    blockers,
    shiftId: shift?._id ? String(shift._id) : null,
    startOpensAt: opensAt ? opensAt.toISOString() : null,
    startOpensDisplay: opensAt ? relativeDateTimeDisplay(opensAt, now) : null,
    shiftStatus: shiftService.shiftStatusFor(assignment, now),
    serverNow: now.toISOString(),
  };
}

/**
 * Today's relevant booking: the running one, else the next ASSIGNED slot that
 * has not ended (earliest start first), else the latest leftover.
 */
export async function resolveTodaysAssignment(pickerId: string, now: Date = new Date()) {
  const from = hubDayStart(now);
  const to = hubDayEnd(now);
  const rows = await PickerShiftAssignment.find({
    userId: oid(pickerId),
    status: { $in: ['STARTED', 'ASSIGNED'] },
    $or: [{ date: { $gte: from, $lte: to } }, { date: null }],
  })
    .populate('shiftId')
    .exec();
  if (rows.length === 0) return null;
  const started = rows.find((r) => r.status === 'STARTED');
  if (started) return started;
  const timed = rows.map((r) => {
    const s = r.shiftId as any;
    const w = s && typeof s === 'object' ? shiftService.shiftStartWindow(s, now) : null;
    return { r, startMs: w?.startAt?.getTime() ?? Infinity, endMs: w?.endAt?.getTime() ?? Infinity };
  });
  const upcoming = timed.filter((t) => t.endMs > now.getTime()).sort((a, b) => a.startMs - b.startMs);
  return (upcoming[0] ?? timed.sort((a, b) => b.startMs - a.startMs)[0]).r;
}

async function ensureAttendanceOnStart(pickerId: string, shiftId: string, location?: { latitude: number; longitude: number }) {
  const existing = await PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null });
  if (existing) return existing;
  const user = await PickerUser.findById(pickerId).select('currentLocationId').lean() as any;
  const shift = await PickerShift.findById(shiftId).lean() as any;
  const lateByMinutes = computeLateness(shift);
  // Upsert on the open session so a retried / concurrent start reuses one record.
  return PickerAttendance.findOneAndUpdate(
    { userId: oid(pickerId), punchOut: null },
    {
      $setOnInsert: {
        punchIn: new Date(),
        locationIn: location,
        shiftId,
        warehouseKey: shift?.warehouseKey || user?.currentLocationId,
        status: 'ON_DUTY',
        lateByMinutes,
        breaks: [],
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

function computeLateness(shift?: { startTime?: string } | null): number {
  const start = parseHhMmToMinutes(shift?.startTime);
  if (start == null) return 0;
  return Math.max(0, hubMinutesNow() - start);
}

/** Extra minutes only count as OT once they exceed the hub's grace window; then all of them count. */
function computeOvertime(
  workedMinutes: number,
  shift?: { startTime?: string; endTime?: string } | null,
  graceMinutes = 0,
): number {
  const extra = workedMinutes - scheduledMinutes(shift);
  return extra > graceMinutes ? extra : 0;
}

async function loadHubSla(warehouseKey?: string | null) {
  const cfg = warehouseKey
    ? await PickerSlaConfig.findOne({ warehouseKey }).select('lateToleranceMinutes overtimeGraceMinutes').lean() as any
    : null;
  return {
    lateToleranceMinutes: cfg?.lateToleranceMinutes ?? pickerConfig.lateToleranceMinutes,
    overtimeGraceMinutes: cfg?.overtimeGraceMinutes ?? pickerConfig.overtimeGraceMinutes,
  };
}

function breakSecondsOf(rec: any, now = new Date()): number {
  return (rec.breaks || []).reduce((s: number, b: any) => {
    const end = b.endTime ? new Date(b.endTime) : rec.punchOut ? new Date(rec.punchOut) : now;
    return s + Math.max(0, Math.floor((end.getTime() - new Date(b.startTime).getTime()) / 1000));
  }, 0);
}

/** Worked seconds excluding breaks; live for an open record. */
function workedSecondsOf(rec: any, now = new Date()): number {
  if (rec.punchOut && (rec.totalWorkedMinutes || 0) > 0) return rec.totalWorkedMinutes * 60;
  const end = rec.punchOut ? new Date(rec.punchOut) : now;
  const gross = Math.floor((end.getTime() - new Date(rec.punchIn).getTime()) / 1000);
  return Math.max(0, gross - breakSecondsOf(rec, now));
}

async function loadShiftsFor(records: any[]): Promise<Map<string, any>> {
  const ids = [...new Set(records.map((r) => r?.shiftId).filter((id) => id && mongoose.isValidObjectId(String(id))).map(String))];
  if (!ids.length) return new Map();
  const shifts = await PickerShift.find({ _id: { $in: ids } }).select('startTime endTime time date warehouseKey').lean() as any[];
  return new Map(shifts.map((s) => [String(s._id), s]));
}

interface AttendanceDay {
  key: string;
  firstIn: Date;
  lastOut: Date | null;
  open: boolean;
  workedMinutes: number;
  overtimeMinutes: number;
  breakMinutes: number;
  scheduledMinutes: number;
  lateByMinutes: number;
  warehouseKey: string | null;
  tone: 'present' | 'half';
}

/**
 * Collapses attendance sessions into hub-local days. Closed sessions keep the OT that was
 * paid at checkout; an open session adds live OT on top of the day's closed total.
 */
function groupAttendanceDays(records: any[], shifts: Map<string, any>, graceMinutes: number, now = new Date()) {
  const days = new Map<string, AttendanceDay & { closedOt: number; shift: any }>();
  const sorted = [...records].sort((a, b) => new Date(a.punchIn).getTime() - new Date(b.punchIn).getTime());
  for (const rec of sorted) {
    const key = hubDateKey(new Date(rec.punchIn));
    const shift = rec.shiftId ? shifts.get(String(rec.shiftId)) || null : null;
    const worked = Math.floor(workedSecondsOf(rec, now) / 60);
    const breaks = Math.floor(breakSecondsOf(rec, now) / 60);
    let day = days.get(key);
    if (!day) {
      day = {
        key,
        firstIn: new Date(rec.punchIn),
        lastOut: null,
        open: false,
        workedMinutes: 0,
        overtimeMinutes: 0,
        breakMinutes: 0,
        scheduledMinutes: scheduledMinutes(shift),
        lateByMinutes: rec.lateByMinutes || 0,
        warehouseKey: rec.warehouseKey || null,
        tone: 'present',
        closedOt: 0,
        shift,
      };
      days.set(key, day);
    }
    day.workedMinutes += worked;
    day.breakMinutes += breaks;
    if (rec.punchOut) {
      day.closedOt += rec.overtimeMinutes || 0;
      const out = new Date(rec.punchOut);
      if (!day.lastOut || out > day.lastOut) day.lastOut = out;
    } else {
      day.open = true;
    }
  }
  for (const day of days.values()) {
    const liveOt = day.open ? Math.max(0, computeOvertime(day.workedMinutes, day.shift, graceMinutes) - day.closedOt) : 0;
    day.overtimeMinutes = day.closedOt + liveOt;
    day.tone = !day.open && day.workedMinutes < day.scheduledMinutes * 0.5 ? 'half' : 'present';
  }
  return days as Map<string, AttendanceDay>;
}

function hubClock(date?: Date | string | null): string | null {
  if (!date) return null;
  const s = new Date(new Date(date).getTime() + 330 * 60000);
  return formatHhMm(`${String(s.getUTCHours()).padStart(2, '0')}:${String(s.getUTCMinutes()).padStart(2, '0')}`);
}

/** Scheduled start/end instants of a shift on its hub-local day (overnight aware). */
function shiftInstants(shift: any, onDay: Date): { startAt: Date | null; endAt: Date | null } {
  const start = parseHhMmToMinutes(shift?.startTime);
  const end = parseHhMmToMinutes(shift?.endTime);
  if (start == null || end == null) return { startAt: null, endAt: null };
  const base = hubDayStart(shift?.date ? new Date(shift.date) : onDay).getTime();
  const startAt = new Date(base + start * 60000);
  const endAt = new Date(base + (end > start ? end : end + 24 * 60) * 60000);
  return { startAt, endAt };
}

// ─── HSD pick stats (orders are picked on the HHD device) ─────────────────────

interface PickStats {
  linked: boolean;
  orders: number;
  units: number;
  pickSeconds: number;
  timedOrders: number;
  lastCompletedAt: Date | null;
  byDay: Map<string, { orders: number; units: number }>;
}

function pickSecondsOf(o: any): number {
  if (Number(o.pickTimeSeconds) > 0) return Math.round(Number(o.pickTimeSeconds));
  if (o.startedAt && o.completedAt) {
    const secs = Math.round((new Date(o.completedAt).getTime() - new Date(o.startedAt).getTime()) / 1000);
    if (secs > 0) return secs;
  }
  if (Number(o.pickTime) > 0) return Math.round(Number(o.pickTime) * 60);
  return 0;
}

async function hhdPickStats(hhdUserId: unknown, from: Date, to: Date): Promise<PickStats> {
  const stats: PickStats = { linked: false, orders: 0, units: 0, pickSeconds: 0, timedOrders: 0, lastCompletedAt: null, byDay: new Map() };
  if (!hhdUserId || !mongoose.isValidObjectId(String(hhdUserId))) return stats;
  stats.linked = true;
  const rows = await HHDCompletedOrder.find({
    userId: oid(String(hhdUserId)),
    completedAt: { $gte: from, $lte: to },
  }).select('unitCount itemCount pickTimeSeconds pickTime startedAt completedAt').lean() as any[];
  for (const o of rows) {
    const units = Number(o.unitCount ?? o.itemCount ?? 0) || 0;
    const secs = pickSecondsOf(o);
    stats.orders += 1;
    stats.units += units;
    if (secs > 0) { stats.pickSeconds += secs; stats.timedOrders += 1; }
    const done = new Date(o.completedAt);
    if (!stats.lastCompletedAt || done > stats.lastCompletedAt) stats.lastCompletedAt = done;
    const key = hubDateKey(done);
    const day = stats.byDay.get(key) || { orders: 0, units: 0 };
    day.orders += 1;
    day.units += units;
    stats.byDay.set(key, day);
  }
  return stats;
}

/** Rank by orders picked in the window among pickers at the same hub with a linked HSD. */
async function hubPickRank(user: any, from: Date, to: Date): Promise<{ rank: number; of: number } | null> {
  if (!user?.hhdUserId || !user.currentLocationId) return null;
  const peers = await PickerUser.find({
    currentLocationId: user.currentLocationId,
    hhdUserId: { $ne: null },
    workforceRole: { $ne: 'rider' },
  }).select('hhdUserId').lean() as any[];
  const ids = peers.map((p) => p.hhdUserId).filter(Boolean);
  if (!ids.length) return null;
  const counts = await HHDCompletedOrder.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { userId: { $in: ids }, completedAt: { $gte: from, $lte: to } } },
    { $group: { _id: '$userId', n: { $sum: 1 } } },
  ]);
  const mine = counts.find((c) => String(c._id) === String(user.hhdUserId))?.n || 0;
  if (!mine) return null;
  return { rank: 1 + counts.filter((c) => c.n > mine).length, of: ids.length };
}

async function creditShiftEarnings(pickerId: string, attendance: any, _shift: any) {
  const worked = attendance.totalWorkedMinutes || 0;
  if (worked <= 0) return;
  const policy = await loadPickerPayPolicy();
  const amount = otPayForMinutes(policy, attendance.overtimeMinutes || 0);
  if (amount > 0) {
    await pickerService.creditEarnings(pickerId, amount, `Overtime ${hubDateKey()}`, String(attendance._id));
  }
}

export async function startAppShift(pickerId: string, shiftId?: string, body?: Record<string, unknown>) {
  const location = readCoords(body);
  let resolved = shiftId;
  if (!resolved || !mongoose.isValidObjectId(resolved)) {
    const assignment = await resolveTodaysAssignment(pickerId);
    if (!assignment) throw new AppError('You have no shift scheduled today.', 404, 'ASSIGNMENT_NOT_FOUND');
    resolved = String((assignment.shiftId as any)?._id || assignment.shiftId);
    if ((assignment as any).status === 'STARTED') {
      await ensureAttendanceOnStart(pickerId, resolved, location);
      return shiftService.startShift(pickerId, resolved, location);
    }
  }
  const result = await shiftService.startShift(pickerId, resolved, location);
  await ensureAttendanceOnStart(pickerId, resolved, location);
  return result;
}

export async function endAppShift(pickerId: string, shiftId?: string, body?: Record<string, unknown>) {
  const location = readCoords(body);
  let resolved = shiftId;
  if (!resolved || !mongoose.isValidObjectId(resolved)) {
    const assignment = await PickerShiftAssignment.findOne({
      userId: oid(pickerId),
      status: 'STARTED',
    }).populate('shiftId');
    if (!assignment) throw new AppError('This shift has not been started.', 404, 'SHIFT_NOT_STARTED');
    resolved = String((assignment.shiftId as any)?._id || assignment.shiftId);
  }
  const attendance = await PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null });
  if (attendance) {
    await punchOutInternal(pickerId, location);
  }
  return shiftService.endShift(pickerId, resolved, location);
}

export async function punchInApp(pickerId: string, body: Record<string, unknown> = {}) {
  const location = readCoords(body);
  const user = await PickerUser.findById(pickerId).select('currentLocationId').lean() as any;
  const assignment = await resolveTodaysAssignment(pickerId);
  const warehouseKey = (assignment as any)?.warehouseKey || user?.currentLocationId;
  const hub = await resolveHub(warehouseKey);
  if (location && hub && hasCoords(hub.coordinates?.latitude, hub.coordinates?.longitude)) {
    const metres = haversineKm(location.latitude, location.longitude, hub.coordinates!.latitude!, hub.coordinates!.longitude!) * 1000;
    const radius = hub.geofenceRadius || pickerConfig.geofenceMeters;
    if (metres > radius) {
      throw AppError.forbidden(`You are too far from ${hub.name} to punch in.`, 'OUTSIDE_GEOFENCE');
    }
  }
  const shift = (assignment as any)?.shiftId;
  const shiftId = body.shiftId ? String(body.shiftId) : shift ? String(shift._id || shift) : undefined;
  if ((assignment as any)?.status !== 'STARTED' && shiftId && mongoose.isValidObjectId(shiftId)) {
    const target = shift && String(shift._id) === shiftId ? shift : await PickerShift.findById(shiftId).lean();
    shiftService.assertShiftStartWindow(target as any);
  }
  return pickerService.punchIn(pickerId, location, shiftId);
}

async function punchOutInternal(
  pickerId: string,
  location?: { latitude: number; longitude: number },
  opts: { at?: Date; checkoutType?: 'manual' | 'auto_shift_end' } = {},
) {
  const attendance = await PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null });
  if (!attendance) throw Object.assign(new Error('Not punched in'), { statusCode: 400 });
  const punchOut = opts.at && opts.at > attendance.punchIn ? opts.at : new Date();
  attendance.punchOut = punchOut;
  attendance.locationOut = location;
  attendance.checkoutType = opts.checkoutType || 'manual';
  for (const b of attendance.breaks as any[]) {
    if (!b.endTime) b.endTime = punchOut;
  }
  const worked = Math.floor((punchOut.getTime() - attendance.punchIn.getTime()) / 60000);
  const breakTime = Math.floor(breakSecondsOf(attendance, punchOut) / 60);
  attendance.totalWorkedMinutes = Math.max(0, worked - breakTime);

  const [shift, user, earlierToday] = await Promise.all([
    attendance.shiftId && mongoose.isValidObjectId(attendance.shiftId)
      ? PickerShift.findById(attendance.shiftId).lean() as Promise<any>
      : Promise.resolve(null),
    PickerUser.findById(pickerId).select('currentLocationId hhdUserId').lean() as Promise<any>,
    PickerAttendance.find({
      userId: oid(pickerId),
      _id: { $ne: attendance._id },
      punchIn: { $gte: hubDayStart(attendance.punchIn), $lte: hubDayEnd(attendance.punchIn) },
      punchOut: { $ne: null },
    }).select('totalWorkedMinutes overtimeMinutes').lean() as Promise<any[]>,
  ]);
  const sla = await loadHubSla(attendance.warehouseKey || user?.currentLocationId);
  if (!attendance.lateByMinutes) attendance.lateByMinutes = computeLateness(shift);

  // OT is a whole-day figure: split shifts on one day share a single schedule.
  const dayWorked = earlierToday.reduce((s, r) => s + (r.totalWorkedMinutes || 0), 0) + attendance.totalWorkedMinutes;
  const dayOtPaid = earlierToday.reduce((s, r) => s + (r.overtimeMinutes || 0), 0);
  attendance.overtimeMinutes = Math.max(0, computeOvertime(dayWorked, shift, sla.overtimeGraceMinutes) - dayOtPaid);
  attendance.overtimeHours = Math.round((attendance.overtimeMinutes / 60) * 10) / 10;
  attendance.regularHours = Math.round(((attendance.totalWorkedMinutes - attendance.overtimeMinutes) / 60) * 10) / 10;
  attendance.status = dayWorked < scheduledMinutes(shift) * 0.5 ? 'half-day' : 'present';

  const picks = await hhdPickStats(user?.hhdUserId, attendance.punchIn, punchOut);
  if (picks.linked) attendance.ordersCompleted = picks.orders;
  await attendance.save();
  await creditShiftEarnings(pickerId, attendance, shift);
  return attendance;
}

export async function punchOutApp(pickerId: string, body: Record<string, unknown> = {}) {
  return punchOutInternal(pickerId, readCoords(body));
}

/** Scheduled end of the shift an open session belongs to; falls back to punch-in + default shift. */
function sessionShiftEnd(rec: any, shift: any): Date {
  const punchIn = new Date(rec.punchIn);
  let { startAt, endAt } = shiftInstants(shift, punchIn);
  // Punched in after midnight for a shift that started the previous evening.
  if (startAt && endAt && startAt.getTime() - punchIn.getTime() > 12 * 3600000) {
    startAt = new Date(startAt.getTime() - 86400000);
    endAt = new Date(endAt.getTime() - 86400000);
  }
  return endAt && endAt > punchIn ? endAt : new Date(punchIn.getTime() + scheduledMinutes(shift) * 60000);
}

/**
 * Checks out pickers who forgot to: a session still open `autoCheckoutAfterMinutes` past its
 * shift end is closed at the scheduled end, so a forgotten checkout never becomes overtime.
 * Pass a pickerId to sweep just that picker (read paths), or omit it for the periodic job.
 */
export async function autoCheckoutStaleAttendance(pickerId?: string): Promise<number> {
  const now = Date.now();
  const graceMs = pickerConfig.autoCheckoutAfterMinutes * 60000;
  const open = await PickerAttendance.find({
    punchOut: null,
    ...(pickerId ? { userId: oid(pickerId) } : {}),
    punchIn: { $lte: new Date(now - graceMs) },
  }).limit(200).lean() as any[];
  if (!open.length) return 0;

  const [shifts, riders] = await Promise.all([
    loadShiftsFor(open),
    PickerUser.find({ _id: { $in: open.map((r) => r.userId) }, workforceRole: 'rider' }).select('_id').lean() as Promise<any[]>,
  ]);
  const riderIds = new Set(riders.map((r) => String(r._id)));

  let closed = 0;
  for (const rec of open) {
    const uid = String(rec.userId);
    if (riderIds.has(uid)) continue;
    const shift = rec.shiftId ? shifts.get(String(rec.shiftId)) || null : null;
    const endAt = sessionShiftEnd(rec, shift);
    if (now < endAt.getTime() + graceMs) continue;
    try {
      await punchOutInternal(uid, undefined, { at: endAt, checkoutType: 'auto_shift_end' });
      if (rec.shiftId && mongoose.isValidObjectId(String(rec.shiftId))) {
        await PickerShiftAssignment.updateMany(
          { userId: rec.userId, shiftId: oid(String(rec.shiftId)), status: 'STARTED' },
          { $set: { status: 'COMPLETED', completedAt: endAt } },
        );
      }
      await PickerUser.updateOne(
        { _id: rec.userId },
        { $set: { isOnline: false, onlineSince: null, activeShiftId: null, onBreak: false } },
      );
      closed += 1;
    } catch (err) {
      console.error('[autoCheckoutStaleAttendance]', uid, (err as Error).message);
    }
  }
  return closed;
}

async function sweepStaleAttendance(pickerId: string) {
  await autoCheckoutStaleAttendance(pickerId).catch((err) => {
    console.error('[autoCheckoutStaleAttendance]', pickerId, (err as Error).message);
  });
}

export async function registerAtLocation(pickerId: string, body: Record<string, unknown> = {}) {
  const hubId = String(body.hubId || body.locationId || body.warehouseKey || body.currentLocationId || '');
  const coords = readCoords(body);
  const updates: Record<string, unknown> = {};
  if (hubId) {
    const { resolveWarehouseKey, ensureOperationalHubs } = await import('./picker.hub');
    await ensureOperationalHubs();
    const resolved = await resolveWarehouseKey(hubId, { fallbackToDefault: false });
    if (!resolved) throw AppError.notFound('Hub', hubId);
    updates.currentLocationId = resolved;
  }
  if (coords) updates.gpsLocation = { ...coords, timestamp: new Date() };
  if (Object.keys(updates).length === 0) throw AppError.badRequest('hubId is required');
  await PickerUser.findByIdAndUpdate(pickerId, { $set: updates });
  await markOnboardingStep(pickerId, 3);
  return { set: true, registered: true, currentLocationId: (updates.currentLocationId as string) || null };
}

// ─── Attendance view models ───────────────────────────────────────────────────

function monthWindow(month?: string) {
  const parsed = parseYearMonth(month);
  const bounds = hubMonthBounds(parsed || new Date());
  return { ...bounds, label: monthLabel(parsed || new Date()) };
}

function classifyDay(day: AttendanceDay | undefined, hadShift: boolean): { badge: string; tone: string; hrs: string } {
  if (!day) return hadShift ? { badge: 'Absent', tone: 'danger', hrs: '—' } : { badge: 'Off', tone: 'neutral', hrs: '—' };
  const hrs = hoursMinutesDisplay(day.workedMinutes);
  if (day.open) return { badge: 'On duty', tone: 'info', hrs };
  if (day.tone === 'half') return { badge: 'Half day', tone: 'warning', hrs };
  if (day.overtimeMinutes > 0) return { badge: 'Present +OT', tone: 'success', hrs };
  return { badge: 'Present', tone: 'success', hrs };
}

function hoursShort(minutes: number): string {
  return `${Math.round((minutes / 60) * 10) / 10}h`.replace(/\.0h$/, 'h');
}

/** Month attendance grouped by day, plus the days a shift was booked (to tell Absent from Off). */
async function loadMonthAttendance(pickerId: string, from: Date, to: Date) {
  await sweepStaleAttendance(pickerId);
  const now = new Date();
  const [records, user, assignments] = await Promise.all([
    PickerAttendance.find({ userId: oid(pickerId), punchIn: { $gte: from, $lte: to } }).lean() as Promise<any[]>,
    PickerUser.findById(pickerId).select('currentLocationId onBreak hhdUserId createdAt').lean() as Promise<any>,
    PickerShiftAssignment.find({
      userId: oid(pickerId),
      date: { $gte: from, $lte: to },
      status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED', 'NO_SHOW'] },
    }).select('date').lean() as Promise<any[]>,
  ]);
  const [shifts, sla, hub] = await Promise.all([
    loadShiftsFor(records),
    loadHubSla(user?.currentLocationId),
    resolveHub(user?.currentLocationId),
  ]);
  const days = groupAttendanceDays(records, shifts, sla.overtimeGraceMinutes, now);
  const bookedDays = new Set(assignments.filter((a) => a.date).map((a) => hubDateKey(new Date(a.date))));
  return { records, user, days, bookedDays, sla, hub, now };
}

export async function getWorkHistory(pickerId: string, month?: string) {
  const { from, to, label } = monthWindow(month);
  const { user, days, bookedDays, hub, now } = await loadMonthAttendance(pickerId, from, to);
  const joinedFrom = user?.createdAt ? hubDayStart(new Date(user.createdAt)).getTime() : from.getTime();

  const rows: any[] = [];
  for (let t = Math.max(from.getTime(), joinedFrom); t <= to.getTime(); t += 86400000) {
    const date = new Date(t);
    if (date > now) break;
    const key = hubDateKey(date);
    const day = days.get(key);
    const isToday = key === hubDateKey(now);
    // Today without a punch yet is not an absence.
    if (!day && isToday) continue;
    const cls = classifyDay(day, bookedDays.has(key));
    rows.push({
      date: dateDisplay(date),
      hub: hub?.name || day?.warehouseKey || '—',
      hrs: cls.hrs,
      badge: cls.badge,
      tone: cls.tone,
    });
  }
  rows.reverse();

  const all = [...days.values()];
  return {
    month: label,
    monthKey: hubDateKey(from).slice(0, 7),
    summary: {
      present: String(all.length),
      overtime: hoursShort(all.reduce((s, d) => s + d.overtimeMinutes, 0)),
      total: hoursShort(all.reduce((s, d) => s + d.workedMinutes, 0)),
    },
    rows,
  };
}

const PRESENT_STATUS_LABEL: Record<string, string> = {
  on_duty: 'On duty',
  on_break: 'On break',
  completed: 'Checked out',
  booked: 'Shift booked',
  none: 'Not checked in',
};

/** Today's live attendance block — independent of the month being viewed. */
async function buildPresentToday(pickerId: string, user: any, sla: { lateToleranceMinutes: number; overtimeGraceMinutes: number }, now: Date) {
  const [todayRecords, openRecord, assignment] = await Promise.all([
    PickerAttendance.find({ userId: oid(pickerId), punchIn: { $gte: hubDayStart(now), $lte: hubDayEnd(now) } }).lean() as Promise<any[]>,
    PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null }).sort({ punchIn: -1 }).lean() as Promise<any>,
    resolveTodaysAssignment(pickerId),
  ]);
  // An overnight session that began yesterday still counts as today's duty.
  const sessions = [...todayRecords];
  if (openRecord && !sessions.some((r) => String(r._id) === String(openRecord._id))) sessions.push(openRecord);
  sessions.sort((a, b) => new Date(a.punchIn).getTime() - new Date(b.punchIn).getTime());

  const shifts = await loadShiftsFor(sessions);
  const assignedShift = (assignment as any)?.shiftId && typeof (assignment as any).shiftId === 'object' ? (assignment as any).shiftId : null;
  const sessionShift = (r: any) => (r?.shiftId ? shifts.get(String(r.shiftId)) : null) || null;
  const shift = sessionShift(openRecord) || assignedShift || sessionShift(sessions[0]) || null;

  const onBreak = Boolean(openRecord && (
    openRecord.status === 'ON_BREAK' || (openRecord.breaks || []).some((b: any) => !b.endTime) || user?.onBreak
  ));
  const state = openRecord ? (onBreak ? 'on_break' : 'on_duty') : sessions.length ? 'completed' : assignment ? 'booked' : 'none';

  const workedSeconds = sessions.reduce((s, r) => s + workedSecondsOf(r, now), 0);
  const breakSeconds = sessions.reduce((s, r) => s + breakSecondsOf(r, now), 0);
  const scheduled = scheduledMinutes(shift);
  const first = sessions[0] || null;
  const lastSession = openRecord ? null : sessions.reduce<any>((latest, r) => (
    r.punchOut && (!latest || new Date(r.punchOut) > new Date(latest.punchOut)) ? r : latest
  ), null);
  const lastOut = lastSession ? new Date(lastSession.punchOut) : null;
  const { startAt, endAt } = shiftInstants(shift, first ? new Date(first.punchIn) : now);
  const todayDays = groupAttendanceDays(sessions, shifts, sla.overtimeGraceMinutes, now);
  const otTodayMinutes = [...todayDays.values()].reduce((s, d) => s + d.overtimeMinutes, 0);

  return {
    shift,
    workedSeconds,
    breakSeconds,
    otTodayMinutes,
    first,
    lastOut,
    open: Boolean(openRecord),
    present: {
      window: timeRangeDisplay(shift?.startTime, shift?.endTime, shift?.time) || null,
      state,
      statusLabel: PRESENT_STATUS_LABEL[state],
      punchedIn: sessions.length > 0,
      onDuty: Boolean(openRecord),
      onBreak,
      punchedInOnTime: first ? (first.lateByMinutes || 0) <= sla.lateToleranceMinutes : false,
      hoursToday: elapsedClock(workedSeconds),
      workedSeconds,
      pct: scheduled > 0 ? Math.min(100, Math.round((workedSeconds / (scheduled * 60)) * 100)) : 0,
      checkInAt: first ? new Date(first.punchIn).toISOString() : null,
      checkOutAt: lastOut ? lastOut.toISOString() : null,
      checkoutType: lastSession ? (lastSession.checkoutType || 'manual') as 'manual' | 'auto_shift_end' : null,
      shiftStartAt: startAt ? startAt.toISOString() : null,
      shiftEndAt: endAt ? endAt.toISOString() : null,
      scheduledMinutes: shift ? scheduled : null,
    },
  };
}

export async function getAttendanceSummary(pickerId: string, month?: string) {
  const { from, to, label } = monthWindow(month);
  const { user, days, sla, hub, now } = await loadMonthAttendance(pickerId, from, to);
  const todayFrom = hubDayStart(now);
  const [today, policy, picksToday] = await Promise.all([
    buildPresentToday(pickerId, user, sla, now),
    loadPickerPayPolicy(),
    hhdPickStats(user?.hhdUserId, todayFrom, now),
  ]);

  const all = [...days.values()];
  const otMinutes = all.reduce((s, d) => s + d.overtimeMinutes, 0);
  const monthShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(hubDateKey(from).slice(5, 7)) - 1];
  // `to` is the last millisecond of the month, so floor (not round) the span.
  const daysInMonth = Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;

  const weeks: { week: string; range: string; hrs: string; amt: string; minutes: number }[] = [];
  if (otMinutes > 0) {
    for (let i = 0; i * 7 < daysInMonth; i++) {
      const d1 = i * 7 + 1;
      const d2 = Math.min(d1 + 6, daysInMonth);
      const mins = all
        .filter((d) => { const n = Number(d.key.slice(8, 10)); return n >= d1 && n <= d2; })
        .reduce((s, d) => s + d.overtimeMinutes, 0);
      weeks.push({
        week: `Week ${i + 1}`,
        range: `${monthShort} ${d1}-${d2}`,
        hrs: `${Math.round((mins / 60) * 10) / 10} hrs`,
        amt: rupees(otPayForMinutes(policy, mins)),
        minutes: mins,
      });
    }
  }

  const presentDays = all.filter((d) => d.tone === 'present').length;
  const halfDays = all.filter((d) => d.tone === 'half').length;

  const firstWeekday = new Date(from.getTime() + 330 * 60000).getUTCDay();
  const cells: { n: string; tone: string; selected: boolean }[] = [];
  for (let i = 0; i < firstWeekday; i++) cells.push({ n: '', tone: 'empty', selected: false });
  const todayKey = hubDateKey(now);
  for (let d = 1; d <= daysInMonth; d++) {
    const key = hubDateKey(new Date(from.getTime() + (d - 1) * 86400000));
    const day = days.get(key);
    cells.push({ n: String(d), tone: day ? day.tone : 'none', selected: key === todayKey });
  }
  while (cells.length % 7 !== 0) cells.push({ n: '', tone: 'empty', selected: false });

  const t = today;
  return {
    present: t.present,
    detailsRows: [
      { k: 'Warehouse / Darkstore', v: hub?.name || '—' },
      { k: 'Punch In', v: hubClock(t.first?.punchIn) || '—' },
      { k: 'Punch Out', v: t.open ? 'On duty' : hubClock(t.lastOut) || '—' },
      { k: 'Expected Punch Out', v: formatHhMm(t.shift?.endTime) || '—' },
      { k: 'Scheduled Hours', v: t.shift ? durationDisplay(scheduledMinutes(t.shift)) || '—' : '—' },
      { k: 'Break Time', v: t.first ? durationDisplay(Math.floor(t.breakSeconds / 60)) || '—' : '—' },
      { k: 'Overtime Today', v: t.first ? durationDisplay(t.otTodayMinutes) || '—' : '—' },
      { k: 'Orders Picked Today', v: picksToday.linked ? String(picksToday.orders) : 'HSD not linked' },
    ],
    ot: {
      totalHrs: `${Math.round((otMinutes / 60) * 10) / 10} hrs`,
      totalMinutes: otMinutes,
      rate: policy.otAmountLabel,
      totalEarnings: rupees(otPayForMinutes(policy, otMinutes)),
      graceMinutes: sla.overtimeGraceMinutes,
      weeks,
    },
    history: {
      month: label,
      monthKey: hubDateKey(from).slice(0, 7),
      dow: ['S', 'M', 'T', 'W', 'T', 'F', 'S'],
      cells,
      presentDays,
      halfDays,
    },
    stats: { presentDays, halfDays, otHours: Math.round((otMinutes / 60) * 10) / 10 },
  };
}

export async function getAttendanceStats(pickerId: string, month?: string) {
  const summary = await getAttendanceSummary(pickerId, month);
  return summary.stats;
}

// ─── Wallet / bank ────────────────────────────────────────────────────────────

export async function getWalletBalanceView(pickerId: string, month?: string) {
  const wallet = await getOrCreateWallet(pickerId);
  const user = await PickerUser.findById(pickerId)
    .select('upiId upiPayoutVerificationStatus upiPayoutRejectionReason upiPayoutSubmittedAt')
    .lean() as any;
  const account = await PickerBankAccount.findOne({ userId: oid(pickerId), isPrimary: true }).lean() as any
    || await PickerBankAccount.findOne({ userId: oid(pickerId) }).lean() as any;
  const { from, to, label } = monthWindow(month);
  const monthCredits = await PickerTransaction.aggregate<{ total: number }>([
    { $match: { userId: oid(pickerId), type: 'credit', status: 'completed', createdAt: { $gte: from, $lte: to } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  const net = monthCredits[0]?.total ?? wallet.totalEarnings ?? 0;
  return {
    month: label,
    netPayout: rupees(net),
    payDate: longPay(nextPayDate()),
    available: rupees(wallet.availableBalance),
    availableAmount: Math.round(wallet.availableBalance || 0),
    pending: rupees(wallet.pendingBalance),
    pendingAmount: Math.round(wallet.pendingBalance || 0),
    currency: wallet.currency || 'INR',
    bankLabel: account ? bankLabel(account.bankName, account.accountNumber) : null,
    bankVerified: Boolean(account?.isVerified),
    bankStatus: account ? bankVerificationStatus(account) : 'none',
    bankSubmittedAt: account?.submittedAt
      ? new Date(account.submittedAt).toISOString()
      : account?.createdAt ? new Date(account.createdAt).toISOString() : null,
    bankRejectionReason: account?.rejectionReason || null,
    upiVerified: user?.upiPayoutVerificationStatus === 'verified',
    upiStatus: user?.upiPayoutVerificationStatus || 'none',
    upiSubmittedAt: user?.upiPayoutSubmittedAt ? new Date(user.upiPayoutSubmittedAt).toISOString() : null,
    upiRejectionReason: user?.upiPayoutRejectionReason || null,
    minWithdrawal: pickerConfig.minWithdrawal,
  };
}

/**
 * Older accounts predate `verificationStatus`, so fall back to the `isVerified` flag.
 */
function bankVerificationStatus(account: any): 'pending' | 'verified' | 'rejected' {
  if (account.verificationStatus) return account.verificationStatus;
  return account.isVerified ? 'verified' : 'pending';
}

function longPay(date: Date): string {
  const s = new Date(date.getTime() + 330 * 60000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${s.getUTCDate()} ${months[s.getUTCMonth()]} ${s.getUTCFullYear()}`;
}

export async function listPayoutTransactions(pickerId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    PickerTransaction.find({ userId: oid(pickerId) }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean() as Promise<any[]>,
    PickerTransaction.countDocuments({ userId: oid(pickerId) }),
  ]);
  const items = rows.map((t) => ({
    id: String(t._id),
    month: monthLabel(new Date(t.createdAt)),
    date: longPay(new Date(t.createdAt)),
    mode: /upi/i.test(t.description || '') ? 'UPI' : 'Bank transfer',
    amt: rupees(t.amount),
    amount: t.amount,
    status: t.status,
    type: t.type,
  }));
  return { items, total, page, limit };
}

export async function getPayoutTransaction(pickerId: string, transactionId: string) {
  if (!mongoose.isValidObjectId(transactionId)) throw AppError.notFound('Transaction');
  const t = await PickerTransaction.findOne({ _id: transactionId, userId: oid(pickerId) }).lean() as any;
  if (!t) throw AppError.notFound('Transaction');
  return {
    id: String(t._id),
    month: monthLabel(new Date(t.createdAt)),
    date: longPay(new Date(t.createdAt)),
    mode: /upi/i.test(t.description || '') ? 'UPI' : 'Bank transfer',
    amt: rupees(t.amount),
    amount: t.amount,
    status: t.status,
    type: t.type,
    description: t.description || null,
    createdAt: new Date(t.createdAt).toISOString(),
  };
}

export async function getAppWithdrawalRequest(pickerId: string, requestId: string) {
  if (!mongoose.isValidObjectId(requestId)) throw AppError.notFound('Withdrawal request');
  const existing = await PickerWithdrawalRequest.findOne({ _id: requestId, userId: oid(pickerId) }).lean() as any;
  if (!existing) throw AppError.notFound('Withdrawal request');
  return {
    id: String(existing._id),
    status: existing.status,
    amount: existing.amount,
    requestedAt: new Date(existing.createdAt).toISOString(),
    paidAt: existing.paidAt ? new Date(existing.paidAt).toISOString() : null,
    rejectionReason: existing.rejectionReason || null,
  };
}

export async function requestAppWithdrawal(
  pickerId: string,
  amount: number,
  accountId?: string,
  idempotencyKey?: string,
) {
  if (!amount || amount <= 0) throw AppError.badRequest('Valid amount is required');
  if (amount < pickerConfig.minWithdrawal) {
    throw AppError.badRequest(`Minimum withdrawal is ₹${pickerConfig.minWithdrawal}.`);
  }

  if (idempotencyKey) {
    const existing = await PickerWithdrawalRequest.findOne({ userId: oid(pickerId), idempotencyKey }).lean() as any;
    if (existing) {
      const wallet = await getOrCreateWallet(pickerId);
      return {
        id: String(existing._id),
        status: existing.status,
        amount: existing.amount,
        requestedAt: new Date(existing.createdAt).toISOString(),
        availableBalance: Math.round(wallet.availableBalance || 0),
      };
    }
  }

  let account = accountId
    ? await PickerBankAccount.findOne({ _id: accountId, userId: oid(pickerId) })
    : await PickerBankAccount.findOne({ userId: oid(pickerId), isPrimary: true })
      || await PickerBankAccount.findOne({ userId: oid(pickerId) });
  if (!account) throw AppError.forbidden('Add a verified bank account before withdrawing.', 'NO_BANK_ACCOUNT');
  if (!account.isVerified && process.env.PICKER_REQUIRE_VERIFIED_BANK !== 'false') {
    // Format-verified accounts may still be unverified; allow withdraw but prefer verified.
  }

  const wallet = await getOrCreateWallet(pickerId);
  if (wallet.availableBalance < amount) throw AppError.badRequest('Insufficient balance');
  wallet.availableBalance -= amount;
  wallet.reservedBalance += amount;
  await wallet.save();

  try {
    const request = await PickerWithdrawalRequest.create({
      userId: oid(pickerId),
      amount,
      accountId: account._id,
      idempotencyKey: idempotencyKey || undefined,
      status: 'PENDING',
    });
    return {
      id: String(request._id),
      status: request.status,
      amount: request.amount,
      requestedAt: request.createdAt.toISOString(),
      availableBalance: Math.round(wallet.availableBalance),
    };
  } catch (err: any) {
    if (err?.code === 11000 && idempotencyKey) {
      wallet.availableBalance += amount;
      wallet.reservedBalance -= amount;
      await wallet.save();
      const existing = await PickerWithdrawalRequest.findOne({ userId: oid(pickerId), idempotencyKey }).lean() as any;
      return {
        id: String(existing._id),
        status: existing.status,
        amount: existing.amount,
        requestedAt: new Date(existing.createdAt).toISOString(),
        availableBalance: Math.round((await getOrCreateWallet(pickerId)).availableBalance),
      };
    }
    wallet.availableBalance += amount;
    wallet.reservedBalance -= amount;
    await wallet.save();
    throw err;
  }
}

function mapBankInput(data: Record<string, unknown>) {
  return {
    accountHolderName: String(data.accountHolderName || data.holderName || data.holder || '').trim(),
    accountNumber: String(data.accountNumber || data.acc || '').replace(/\s/g, ''),
    ifscCode: String(data.ifscCode || data.ifsc || '').trim().toUpperCase(),
    bankName: data.bankName || data.bank ? String(data.bankName || data.bank).trim() : undefined,
    branchName: data.branchName ? String(data.branchName).trim() : undefined,
    isPrimary: data.isPrimary === true || data.isPrimary === 'true',
  };
}

function toBankDto(a: any) {
  return {
    id: String(a._id),
    accountHolderName: a.accountHolderName,
    bankName: a.bankName || null,
    accountNumberMasked: maskAccountNumber(a.accountNumber),
    ifscCode: a.ifscCode,
    branchName: a.branchName || null,
    isVerified: Boolean(a.isVerified),
    isPrimary: Boolean(a.isPrimary),
    verificationStatus: bankVerificationStatus(a),
    rejectionReason: a.rejectionReason || null,
    submittedAt: a.submittedAt
      ? new Date(a.submittedAt).toISOString()
      : a.createdAt ? new Date(a.createdAt).toISOString() : null,
    reviewedAt: a.reviewedAt ? new Date(a.reviewedAt).toISOString() : null,
    label: bankLabel(a.bankName, a.accountNumber),
  };
}

export async function listBankAccountViews(pickerId: string) {
  const accounts = await PickerBankAccount.find({ userId: oid(pickerId) }).lean();
  return accounts.map(toBankDto);
}

export async function addBankAccountApp(pickerId: string, data: Record<string, unknown>) {
  const mapped = mapBankInput(data);
  if (!mapped.accountNumber && !mapped.ifscCode && !mapped.accountHolderName) {
    const existing = await PickerBankAccount.find({ userId: oid(pickerId) }).lean();
    if (existing.length) return toBankDto(existing.find((a) => a.isPrimary) || existing[0]);
    throw AppError.validation('Bank details are required', [
      { field: 'accountNumber', message: 'Account number is required' },
      { field: 'ifscCode', message: 'IFSC is required' },
    ]);
  }
  if (!mapped.accountHolderName || mapped.accountNumber.length < 9 || mapped.accountNumber.length > 18 || !IFSC_RE.test(mapped.ifscCode)) {
    const details = [];
    if (!mapped.accountHolderName) details.push({ field: 'accountHolderName', message: 'Account holder name is required' });
    if (mapped.accountNumber.length < 9 || mapped.accountNumber.length > 18) details.push({ field: 'accountNumber', message: 'Account number must be 9–18 digits' });
    if (!IFSC_RE.test(mapped.ifscCode)) details.push({ field: 'ifscCode', message: 'Enter a valid IFSC code' });
    throw AppError.validation('Invalid bank details', details);
  }

  const userId = oid(pickerId);
  const count = await PickerBankAccount.countDocuments({ userId });
  if (mapped.isPrimary || count === 0) {
    await PickerBankAccount.updateMany({ userId }, { isPrimary: false });
    mapped.isPrimary = true;
  }
  const created = await PickerBankAccount.create({
    userId,
    ...mapped,
    isVerified: false,
    verificationStatus: 'pending',
    rejectionReason: '',
    submittedAt: new Date(),
  });
  await markOnboardingStep(pickerId, 8);
  return toBankDto(created);
}

export async function verifyBankAccountApp(pickerId: string, body: Record<string, unknown>) {
  const mapped = mapBankInput(body);
  const ifsc = mapped.ifscCode || String(body.ifsc || '').toUpperCase();
  const acc = mapped.accountNumber || String(body.accountNumber || body.acc || '');
  const holder = mapped.accountHolderName || String(body.holderName || body.holder || '');
  // Format check only (no penny-drop provider). Read-only on purpose: writing the
  // holder name here would change an already-approved account without re-review.
  const valid = IFSC_RE.test(ifsc) && /^\d{9,18}$/.test(acc);
  return { valid, holderName: holder || null };
}

export async function updateBankAccountApp(pickerId: string, accountId: string, data: Record<string, unknown>) {
  const mapped = mapBankInput(data);
  const updates: Record<string, unknown> = {};
  if (mapped.accountHolderName) updates.accountHolderName = mapped.accountHolderName;
  if (mapped.accountNumber) updates.accountNumber = mapped.accountNumber;
  if (mapped.ifscCode) updates.ifscCode = mapped.ifscCode;
  if (mapped.bankName) updates.bankName = mapped.bankName;
  if (mapped.branchName) updates.branchName = mapped.branchName;

  // Changing the payout destination invalidates any prior review.
  if (mapped.accountNumber || mapped.ifscCode || mapped.accountHolderName) {
    Object.assign(updates, {
      isVerified: false,
      verificationStatus: 'pending',
      rejectionReason: '',
      submittedAt: new Date(),
      reviewedAt: null,
      reviewedBy: null,
    });
  }

  const account = await PickerBankAccount.findOneAndUpdate(
    { _id: accountId, userId: oid(pickerId) },
    { $set: updates },
    { new: true },
  );
  if (!account) throw AppError.notFound('Bank account');
  return toBankDto(account);
}

export async function setDefaultBankAccount(pickerId: string, accountId: string) {
  const account = await PickerBankAccount.findOne({ _id: accountId, userId: oid(pickerId) });
  if (!account) throw AppError.notFound('Bank account');
  await PickerBankAccount.updateMany({ userId: oid(pickerId) }, { isPrimary: false });
  account.isPrimary = true;
  await account.save();
  return toBankDto(account);
}

export async function deleteBankAccountApp(pickerId: string, accountId: string) {
  const account = await PickerBankAccount.findOne({ _id: accountId, userId: oid(pickerId) });
  if (!account) throw AppError.notFound('Bank account');
  const wasPrimary = account.isPrimary;
  await account.deleteOne();
  if (wasPrimary) {
    const next = await PickerBankAccount.findOne({ userId: oid(pickerId) });
    if (next) { next.isPrimary = true; await next.save(); }
  }
  return { accountId, deleted: true };
}

// ─── Notifications / FAQ / support / account ──────────────────────────────────

export async function listNotificationViews(pickerId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const query = { userId: oid(pickerId) };
  const [rows, total, unread] = await Promise.all([
    PickerNotification.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean() as Promise<any[]>,
    PickerNotification.countDocuments(query),
    PickerNotification.countDocuments({ ...query, read: false }),
  ]);
  const items = rows.map((n) => {
    const style = NOTIFICATION_STYLE[n.type] || NOTIFICATION_STYLE.system;
    return {
      id: String(n._id),
      type: n.type,
      icon: style.icon,
      color: style.color,
      bg: style.bg,
      title: n.title,
      body: n.body,
      time: relativeTimeAgo(new Date(n.createdAt)),
      createdAt: new Date(n.createdAt).toISOString(),
      read: Boolean(n.read),
    };
  });
  return { items, total, unread, page, limit };
}

export async function listFaqItems(category?: string, limit = 20) {
  const primary = await supportService.listFaqs({ category: category || 'picker', limit });
  let faqs = primary.faqs || [];
  if (!category && faqs.length === 0) {
    const fallback = await supportService.listFaqs({ limit });
    faqs = fallback.faqs || [];
  }
  return faqs.map((f: any) => ({ q: f.q, a: f.a, id: f.id, category: f.category, order: f.order }));
}

export async function createPickerTicket(pickerId: string, body: Record<string, unknown>) {
  const subject = String(body.subject || 'Support request').trim();
  const message = String(body.message || body.description || '').trim();
  if (!message) throw AppError.badRequest('description is required');
  const created = await supportService.createSupportTicket(pickerId, {
    subject: subject.length >= 3 ? subject : message.slice(0, 80),
    message,
    category: String(body.category || 'other'),
  });
  return { ok: true, id: created.id, ticketNumber: created.ticketNumber, status: created.status };
}

export async function requestAccountDeletion(pickerId: string, reason?: string) {
  await PickerUser.findByIdAndUpdate(pickerId, {
    deletionRequestedAt: new Date(),
    deletionReason: reason || '',
    status: 'DELETION_PENDING',
  });
  return { requested: true };
}

// ─── Performance / home ───────────────────────────────────────────────────────

function pickAccuracy(stats?: any): number | null {
  const successful = Number(stats?.successfulUnits || 0);
  const denom = successful + Number(stats?.misScans || 0) + Number(stats?.shortPicks || 0);
  return denom === 0 ? null : Math.round((successful / denom) * 100);
}

function avgPickLabel(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

export async function getPerformanceView(pickerId: string) {
  await sweepStaleAttendance(pickerId);
  const user = await PickerUser.findById(pickerId).select('currentLocationId hhdUserId').lean() as any;
  if (!user) throw AppError.notFound('User');
  const now = new Date();
  const from = hubDayStart(now);
  const to = hubDayEnd(now);
  const weekStart = new Date(from.getTime() - ((new Date(from.getTime() + 330 * 60000).getUTCDay() + 6) % 7) * 86400000);
  const weekEnd = new Date(weekStart.getTime() + 7 * 86400000 - 1);

  const [hub, weekDocs, walletToday, picksToday, hhdUser, rank] = await Promise.all([
    resolveHub(user.currentLocationId),
    PickerAttendance.find({ userId: oid(pickerId), punchIn: { $gte: weekStart, $lte: weekEnd } }).lean() as Promise<any[]>,
    PickerTransaction.aggregate<{ total: number }>([
      { $match: { userId: oid(pickerId), type: 'credit', status: 'completed', createdAt: { $gte: from, $lte: to } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    hhdPickStats(user.hhdUserId, from, to),
    user.hhdUserId ? HHDUser.findById(user.hhdUserId).select('accuracyStats shift').lean() as Promise<any> : Promise.resolve(null),
    hubPickRank(user, from, to),
  ]);

  const minutesToday = weekDocs
    .filter((r) => hubDateKey(new Date(r.punchIn)) === hubDateKey(now) || !r.punchOut)
    .reduce((s, r) => s + Math.floor(workedSecondsOf(r, now) / 60), 0);
  const accuracy = pickAccuracy(hhdUser?.accuracyStats);
  const pickHours = picksToday.pickSeconds > 0 ? picksToday.pickSeconds / 3600 : minutesToday / 60;
  const speed = picksToday.units > 0 && pickHours > 0 ? Math.round(picksToday.units / pickHours) : null;
  const avgPick = picksToday.timedOrders > 0 ? picksToday.pickSeconds / picksToday.timedOrders : null;
  const rankLabel = rank ? `#${rank.rank} of ${rank.of}` : null;
  const dailyTarget = Number(hhdUser?.shift?.dailyTarget) || 0;

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const todayKey = hubDateKey(now);
  const weekBars = [];
  let weekTotalMinutes = 0;
  for (let i = 0; i < 7; i++) {
    const dayFrom = new Date(weekStart.getTime() + i * 86400000);
    const key = hubDateKey(dayFrom);
    const mins = weekDocs
      .filter((r) => hubDateKey(new Date(r.punchIn)) === key)
      .reduce((s, r) => s + Math.floor(workedSecondsOf(r, now) / 60), 0);
    weekTotalMinutes += mins;
    weekBars.push({
      d: dayNames[new Date(dayFrom.getTime() + 330 * 60000).getUTCDay()],
      date: key,
      minutes: mins,
      label: mins > 0 ? durationDisplay(mins) : null,
      pct: Math.min(100, Math.round((mins / pickerConfig.defaultShiftMinutes) * 100)),
      highlight: key === todayKey,
    });
  }

  return {
    cards: [
      {
        icon: 'package', color: '#0E8F8A', bg: '#E0F2F0',
        value: String(picksToday.orders),
        label: "Today's Orders",
        caption: picksToday.linked
          ? `${picksToday.units} items picked${dailyTarget ? ` · target ${dailyTarget}` : ''}`
          : 'Link your HSD to track picks',
      },
      {
        icon: 'target', color: '#1E8E43', bg: '#EAF5EC',
        value: accuracy != null ? `${accuracy}%` : '—',
        label: 'Pick Accuracy',
        caption: accuracy != null ? 'Correct scans on HSD' : 'No scans recorded yet',
      },
      {
        icon: 'zap', color: '#E8A317', bg: '#FCF2DC',
        value: speed != null ? String(speed) : '—',
        label: 'Items / Hour',
        caption: avgPick != null ? `Avg ${avgPickLabel(avgPick)} per order` : 'No timed picks today',
      },
      {
        icon: 'trophy', color: '#1E8E43', bg: '#EAF5EC',
        value: rank ? `#${rank.rank}` : '—',
        label: 'Hub Rank',
        caption: rank ? `of ${rank.of} pickers today` : 'Complete picks to get ranked',
      },
    ],
    todaysEarnings: rupees(walletToday[0]?.total || 0),
    todaysEarningsAmount: Math.round(walletToday[0]?.total || 0),
    hub: hub?.name || null,
    weekBars,
    weekTotalMinutes,
    weekTotalLabel: weekTotalMinutes > 0 ? durationDisplay(weekTotalMinutes) : null,
    home: {
      rank: rankLabel,
      accuracy,
      speedLabel: speed != null ? `${speed} items/hr` : null,
      speedPct: speed != null ? Math.min(100, Math.round((speed / pickerConfig.targetUnitsPerHour) * 100)) : 0,
      completedToday: picksToday.orders,
    },
    orders: {
      linked: picksToday.linked,
      completedToday: picksToday.orders,
      unitsToday: picksToday.units,
      dailyTarget: dailyTarget || null,
      lastCompletedAt: picksToday.lastCompletedAt ? picksToday.lastCompletedAt.toISOString() : null,
    },
  };
}

/** Day-by-day hours, OT and HSD picks for a month (`month=YYYY-MM`, defaults to current). */
export async function getPerformanceHistoryView(pickerId: string, month?: string) {
  const { from, to, label } = monthWindow(month);
  const { user, days, now } = await loadMonthAttendance(pickerId, from, to);
  const until = to > now ? now : to;
  const picks = await hhdPickStats(user?.hhdUserId, from, until);

  const rows: any[] = [];
  for (let t = from.getTime(); t <= until.getTime(); t += 86400000) {
    const date = new Date(t);
    const key = hubDateKey(date);
    const day = days.get(key);
    const p = picks.byDay.get(key);
    if (!day && !p) continue;
    rows.push({
      date: key,
      dateDisplay: dateDisplay(date),
      workedMinutes: day?.workedMinutes || 0,
      workedLabel: day ? hoursMinutesDisplay(day.workedMinutes) : '—',
      overtimeMinutes: day?.overtimeMinutes || 0,
      orders: p?.orders || 0,
      units: p?.units || 0,
    });
  }
  rows.reverse();

  return {
    month: label,
    monthKey: hubDateKey(from).slice(0, 7),
    hhdLinked: picks.linked,
    totals: {
      daysWorked: days.size,
      workedMinutes: [...days.values()].reduce((s, d) => s + d.workedMinutes, 0),
      overtimeMinutes: [...days.values()].reduce((s, d) => s + d.overtimeMinutes, 0),
      orders: picks.orders,
      units: picks.units,
    },
    history: rows,
  };
}

// ─── Admin: Roster ────────────────────────────────────────────────────────────

export async function getAdminRoster(dateStr?: string) {
  const targetDate = dateStr ? new Date(dateStr) : new Date();
  const dayStart = hubDayStart(targetDate);
  const dayEnd = hubDayEnd(targetDate);

  const [shifts, assignments, attendances] = await Promise.all([
    PickerShift.find({
      status: { $in: ['SCHEDULED', 'ACTIVE', 'COMPLETED'] },
      $or: [{ date: { $gte: dayStart, $lte: dayEnd } }, { date: null }, { date: { $exists: false } }],
    }).lean() as Promise<any[]>,
    PickerShiftAssignment.find({ date: { $gte: dayStart, $lte: dayEnd } })
      .populate('userId', 'name')
      .lean() as Promise<any[]>,
    PickerAttendance.find({ punchIn: { $gte: dayStart, $lte: dayEnd } }).lean() as Promise<any[]>,
  ]);

  const attendedUserIds = new Set(attendances.map((a) => String(a.userId)));

  const entries = shifts.map((shift) => {
    const shiftAssignments = assignments.filter((a) => String(a.shiftId) === String(shift._id));
    const confirmed = shiftAssignments.filter((a) => attendedUserIds.has(String(a.userId))).length;
    const noShows = shiftAssignments.filter((a) => a.status === 'NO_SHOW').length;
    const assigned = shiftAssignments.length;
    const target = shift.capacity || 1;
    const gap = Math.max(0, target - confirmed);
    const fillPct = target > 0 ? confirmed / target : 0;
    const statusLabel = gap === 0 ? 'Full' : fillPct < 0.5 ? 'Under-staffed' : 'Partial';
    const tone = gap === 0 ? 'green' : fillPct < 0.5 ? 'red' : 'amber';

    return {
      id: String(shift._id),
      shift: shift.name,
      location: shift.warehouseKey || shift.site || '—',
      assigned: String(assigned),
      target: String(target),
      confirmed: String(confirmed),
      noShows: String(noShows),
      gap: String(gap),
      starts: shift.startTime || '—',
      hours: shift.duration || '—',
      status: { label: statusLabel, tone },
      tab: 'Today',
      pickers: shiftAssignments.map((a) => ({ id: String(a.userId?._id || a.userId), name: a.userId?.name || '—' })),
      pickerNames: shiftAssignments.map((a) => a.userId?.name || '—'),
    };
  });

  const totAssigned = entries.reduce((s, e) => s + parseInt(e.assigned, 10), 0);
  const totConfirmed = entries.reduce((s, e) => s + parseInt(e.confirmed, 10), 0);
  const totTarget = entries.reduce((s, e) => s + parseInt(e.target, 10), 0);
  const totNoShows = entries.reduce((s, e) => s + parseInt(e.noShows || '0', 10), 0);

  return {
    entries,
    kpis: {
      rosteredToday: totAssigned,
      confirmed: totConfirmed,
      unfilled: Math.max(0, totTarget - totConfirmed),
      noShows: totNoShows,
      swapRequests: 0,
      fillRate: totTarget > 0 ? Math.round((totConfirmed / totTarget) * 100) : 0,
    },
  };
}

export async function getAvailablePickersForShift(shiftName: string, dateStr?: string) {
  const targetDate = dateStr ? new Date(dateStr) : new Date();
  const dayStart = hubDayStart(targetDate);
  const dayEnd = hubDayEnd(targetDate);

  const [pickers, assignments] = await Promise.all([
    PickerUser.find({ status: 'ACTIVE' }).select('name phone phoneIsPlaceholder currentLocationId').lean() as Promise<any[]>,
    PickerShiftAssignment.find({
      date: { $gte: dayStart, $lte: dayEnd },
      status: { $in: ['ASSIGNED', 'STARTED'] },
    }).populate('shiftId', 'name').lean() as Promise<any[]>,
  ]);

  return pickers.map((p) => {
    const assignment = assignments.find((a) => String(a.userId) === String(p._id));
    const assignedShiftName = assignment ? (assignment.shiftId as any)?.name || null : null;
    return {
      id: String(p._id),
      name: p.name || '—',
      phone: p.phoneIsPlaceholder ? null : (p.phone || null),
      location: p.currentLocationId || '—',
      alreadyAssigned: assignedShiftName === shiftName,
      currentShift: assignedShiftName,
    };
  });
}

export async function assignPickerToRoster(
  pickerId: string,
  shiftName: string,
  shiftTime?: string,
  rosterDate?: string,
) {
  const targetDate = rosterDate ? new Date(rosterDate) : new Date();
  const dayStart = hubDayStart(targetDate);
  const shift = await PickerShift.findOne({ name: shiftName }).lean() as any;
  if (!shift) throw AppError.notFound('Shift');
  await PickerShiftAssignment.findOneAndUpdate(
    { userId: oid(pickerId), shiftId: shift._id, date: dayStart },
    { $setOnInsert: { status: 'ASSIGNED', warehouseKey: shift.warehouseKey } },
    { upsert: true, new: true },
  );
  return { assigned: true, pickerId, shiftName, shiftTime: shiftTime || shift.startTime };
}

export async function removePickerFromRoster(pickerId: string, shiftName: string) {
  const shift = await PickerShift.findOne({ name: shiftName }).lean() as any;
  if (!shift) throw AppError.notFound('Shift');
  const dayStart = hubDayStart();
  await PickerShiftAssignment.findOneAndUpdate(
    { userId: oid(pickerId), shiftId: shift._id, date: { $gte: dayStart } },
    { status: 'CANCELLED', cancelledAt: new Date() },
  );
  return { removed: true, pickerId, shiftName };
}

// ─── Admin: Earnings ──────────────────────────────────────────────────────────

export async function getAdminPickerEarnings() {
  const [withdrawals, pickers] = await Promise.all([
    PickerWithdrawalRequest.find({}).sort({ createdAt: -1 }).limit(100).lean() as Promise<any[]>,
    PickerUser.find({}).select('name phone phoneIsPlaceholder').lean() as Promise<any[]>,
  ]);

  const pickerMap = new Map(pickers.map((p) => [String(p._id), p]));

  return withdrawals.map((w) => {
    const picker = pickerMap.get(String(w.userId));
    const statusLabel = w.status === 'PENDING' ? 'Pending approval'
      : w.status === 'APPROVED' ? 'Approved'
      : w.status === 'PAID' ? 'Paid'
      : 'Rejected';
    const tone = w.status === 'PAID' ? 'green'
      : w.status === 'PENDING' ? 'amber'
      : w.status === 'APPROVED' ? 'blue'
      : 'red';
    return {
      id: String(w._id),
      kind: 'picker' as const,
      ref: `WD-${String(w._id).slice(-6).toUpperCase()}`,
      person: picker?.name || '—',
      personLine: picker?.phoneIsPlaceholder ? null : (picker?.phone || null),
      metrics: [
        { label: 'Amount', value: rupees(w.amount) },
        { label: 'Currency', value: w.currency || 'INR' },
      ],
      net: rupees(w.amount),
      status: { label: statusLabel, tone },
      tab: w.status === 'PENDING' ? 'Pending' : w.status === 'PAID' ? 'Paid' : 'All',
    };
  });
}

function settle<T, F>(label: string, promise: Promise<T>, fallback: F): Promise<T | F> {
  return promise.catch((err) => {
    console.error(`[getHomeSummary] ${label}`, err);
    return fallback;
  });
}

export async function getHomeSummary(
  pickerId: string,
  coords?: { latitude: number; longitude: number },
  accuracyM?: number,
) {
  await sweepStaleAttendance(pickerId);
  const user = await PickerUser.findById(pickerId).lean() as any;
  if (!user) throw AppError.notFound('User');

  const emptyPerf = {
    cards: [] as unknown[],
    todaysEarnings: rupees(0),
    hub: null as string | null,
    weekBars: [] as unknown[],
    home: { rank: '—', accuracy: 0, speedLabel: '0 items/hr', speedPct: 0 },
  };

  const [profile, wallet, device, assignment, unread, readiness, perf, hub, hhdPending, hubOrders, incentives] = await Promise.all([
    settle('profile', getAppProfile(pickerId), null),
    settle('wallet', getWalletBalanceView(pickerId), null),
    settle('device', getAssignedDeviceView(pickerId), { device: null, rows: [] }),
    settle('assignment', resolveTodaysAssignment(pickerId), null),
    settle('unread', PickerNotification.countDocuments({ userId: oid(pickerId), read: false }), 0),
    settle('readiness', getShiftReadiness(pickerId, coords, accuracyM), {
      ready: false, accuracyM: 0, onSite: false, distanceM: null, geofenceM: 0, hub: null, blockers: [],
    }),
    settle('performance', getPerformanceView(pickerId), emptyPerf),
    settle('hub', resolveHub(user.currentLocationId), null),
    settle(
      'hhdPending',
      HHDOrder.countDocuments({
        status: { $in: ['pending', 'received', 'bag_scanned', 'picking'] },
        $or: [
          { hubKey: user.currentLocationId || DEFAULT_HUB_KEY },
          { hubKey: null },
          { hubKey: { $exists: false } },
        ],
      }),
      0,
    ),
    settle(
      'hubOrders',
      Order.countDocuments({
        status: { $in: ['confirmed', 'getting-packed'] },
        $or: [
          { offerHubKey: user.currentLocationId || DEFAULT_HUB_KEY },
          { offerHubKey: null },
          { offerHubKey: { $exists: false } },
        ],
      }),
      0,
    ),
    settle(
      'incentives',
      PickerTransaction.aggregate<{ total: number }>([
        {
          $match: {
            userId: oid(pickerId),
            type: 'credit',
            status: 'completed',
            description: { $regex: /incentive|bonus/i },
            createdAt: { $gte: hubDayStart(), $lte: hubDayEnd() },
          },
        },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      [] as { total: number }[],
    ),
  ]);

  const shift = (assignment as any)?.shiftId;
  const startedAt = (assignment as any)?.startedAt ? new Date((assignment as any).startedAt) : null;
  const active = (assignment as any)?.status === 'STARTED';
  const homeNow = new Date();
  const startWindow = shift && typeof shift === 'object' ? shiftService.shiftStartWindow(shift, homeNow) : null;
  const elapsedSeconds = startedAt && active ? Math.max(0, Math.floor((Date.now() - startedAt.getTime()) / 1000)) : 0;
  const shiftStatus = shiftService.shiftStatusFor(assignment, homeNow);
  const pickOrders = (perf as any)?.orders || {};
  const completedToday = Number(pickOrders.completedToday) || 0;
  const dailyTarget = Number(pickOrders.dailyTarget) || 0;
  const pending = Number(hhdPending) || 0;
  const progress = dailyTarget > 0
    ? Math.min(100, Math.round((completedToday / dailyTarget) * 100))
    : completedToday + pending > 0 ? Math.round((completedToday / (completedToday + pending)) * 100) : 0;
  const lastPickAt = pickOrders.lastCompletedAt ? new Date(pickOrders.lastCompletedAt) : null;
  const syncedLabel = !pickOrders.linked
    ? 'HSD not linked yet. Ask your hub manager.'
    : lastPickAt
      ? `Last pick ${relativeTimeAgo(lastPickAt)}${dailyTarget ? ` · target ${dailyTarget}` : ''}`
      : 'No picks yet today';
  const displayName = profile?.name || user.name || null;

  return {
    picker: {
      id: profile?.id || String(user._id).slice(-4),
      name: firstName(displayName),
      initials: initialsFromName(displayName) || 'SP',
      role: profile?.role || pickerDisplayRole(user),
    },
    hub: {
      name: profile?.hub || hub?.name || null,
      address: hub?.address || null,
      accuracy: accuracyM != null ? `±${Math.round(accuracyM)} m` : null,
      onSite: Boolean(readiness?.onSite),
    },
    shift: {
      window: timeRangeDisplay(shift?.startTime, shift?.endTime, shift?.time) || null,
      /** `active` = checked in (STARTED). `status` is the full booking status. */
      active,
      status: shiftStatus ?? 'NONE',
      shiftId: shift?._id ? String(shift._id) : null,
      startAt: startWindow?.startAt ? startWindow.startAt.toISOString() : null,
      startedAt: startedAt ? startedAt.toISOString() : null,
      elapsedSeconds,
      onBreak: Boolean(user.onBreak),
      startOpensAt: startWindow?.opensAt ? startWindow.opensAt.toISOString() : null,
      startOpensDisplay: startWindow?.opensAt ? relativeDateTimeDisplay(startWindow.opensAt, homeNow) : null,
      endAt: startWindow?.endAt ? startWindow.endAt.toISOString() : null,
      serverNow: homeNow.toISOString(),
    },
    balance: {
      available: wallet?.available || rupees(0),
      pending: `${wallet?.pending || rupees(0)} pending`,
      availableAmount: wallet?.availableAmount || 0,
    },
    orders: {
      count: completedToday,
      completedToday,
      pending,
      hubOpen: Number(hubOrders) || 0,
      syncedLabel,
      progress,
    },
    metrics: {
      todaysEarnings: (perf as any)?.todaysEarnings || rupees(0),
      incentivesToday: rupees((incentives as { total: number }[])[0]?.total || 0),
    },
    performance: (perf as any)?.home || emptyPerf.home,
    device: {
      collected: Boolean(device?.device),
      id: device?.device?.id || null,
      copy: device?.device ? null : 'Enter the manager OTP to receive your HHD',
    },
    unreadNotifications: unread || 0,
  };
}
