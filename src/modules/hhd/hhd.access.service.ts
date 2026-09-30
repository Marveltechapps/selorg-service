import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { PickerUser, IPickerUser } from '../picker/picker.models';
import { HHDUser, IHHDUser, HHDRefreshToken } from './hhd.models';
import { USER_ROLE } from './hhd.constants';

/**
 * HSD (handheld device) is a Picker-only app. The workforce `picker_users`
 * account is the source of truth for identity (name / phone / email) and role;
 * `hhd_users` is the device-side account that orders, bags and scans key on.
 * Every HSD login, token check and socket connection goes through this module.
 */

export const HSD_ACCESS_CODE = {
  ACCOUNT_NOT_FOUND: 'HSD_ACCOUNT_NOT_FOUND',
  ROLE_FORBIDDEN: 'HSD_ROLE_FORBIDDEN',
  USER_INACTIVE: 'USER_INACTIVE',
  IDENTITY_CONFLICT: 'HSD_IDENTITY_CONFLICT',
} as const;

export type HsdAccessCode = (typeof HSD_ACCESS_CODE)[keyof typeof HSD_ACCESS_CODE];

export const HSD_ACCESS_MESSAGE: Record<HsdAccessCode, string> = {
  HSD_ACCOUNT_NOT_FOUND: 'No Picker account is registered with these details.',
  HSD_ROLE_FORBIDDEN: 'Access denied. HSD is available only for Picker users.',
  USER_INACTIVE: 'Your Picker account is not active. Please contact your supervisor.',
  HSD_IDENTITY_CONFLICT:
    'Your account details conflict with another account. Please contact your supervisor.',
};

const HSD_ACCESS_STATUS: Record<HsdAccessCode, number> = {
  HSD_ACCOUNT_NOT_FOUND: 404,
  HSD_ROLE_FORBIDDEN: 403,
  USER_INACTIVE: 403,
  HSD_IDENTITY_CONFLICT: 409,
};

export function hsdAccessError(code: HsdAccessCode): AppError {
  return new AppError(HSD_ACCESS_MESSAGE[code], HSD_ACCESS_STATUS[code], code);
}

export interface PickerAccountFacts {
  workforceRole?: string | null;
  status?: string | null;
}

export interface HhdAccountFacts {
  role?: string | null;
  isActive?: boolean | null;
}

/**
 * Pure eligibility rule. A missing / unknown role is never treated as Picker.
 * Returns the denial code, or null when the account may use HSD.
 */
export function evaluateHsdEligibility(
  picker: PickerAccountFacts | null | undefined,
  hhd?: HhdAccountFacts | null,
): HsdAccessCode | null {
  if (!picker) return HSD_ACCESS_CODE.ACCOUNT_NOT_FOUND;
  if (String(picker.workforceRole ?? '').trim().toLowerCase() !== 'picker') {
    return HSD_ACCESS_CODE.ROLE_FORBIDDEN;
  }
  if (String(picker.status ?? '').trim().toUpperCase() !== 'ACTIVE') {
    return HSD_ACCESS_CODE.USER_INACTIVE;
  }
  if (hhd) {
    if (String(hhd.role ?? '').trim().toLowerCase() !== USER_ROLE.PICKER) {
      return HSD_ACCESS_CODE.ROLE_FORBIDDEN;
    }
    if (hhd.isActive === false) return HSD_ACCESS_CODE.USER_INACTIVE;
  }
  return null;
}

export function normalizeHsdMobile(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  let d = digits;
  if (digits.length === 12 && digits.startsWith('91')) d = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) d = digits.slice(1);
  else if (digits.length > 10) d = digits.slice(-10);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

export function normalizeHsdEmail(raw: unknown): string | null {
  const s = String(raw ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

/** Real (non-placeholder) phone on a picker account, as 10 digits. */
export function pickerRealPhone(picker: Pick<IPickerUser, 'phone' | 'phoneIsPlaceholder'>): string | null {
  if (picker.phoneIsPlaceholder) return null;
  return normalizeHsdMobile(picker.phone);
}

export type HsdLoginIdentity = { mobile: string } | { email: string };

/**
 * Find the workforce account behind a login identity. Email is not unique on
 * `picker_users`, so when several accounts share it the single Picker-role
 * account wins; more than one Picker-role match is ambiguous and refused.
 */
export async function findPickerAccount(identity: HsdLoginIdentity): Promise<IPickerUser | null> {
  if ('mobile' in identity) {
    return (await PickerUser.findOne({
      phone: identity.mobile,
      phoneIsPlaceholder: { $ne: true },
    })) as IPickerUser | null;
  }
  // `picker_users.email` is not lower-cased by the schema; fall back to a
  // case-insensitive match when the indexed exact lookup misses.
  let matches = (await PickerUser.find({ email: identity.email }).limit(5)) as IPickerUser[];
  if (!matches.length) {
    const escaped = identity.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    matches = (await PickerUser.find({ email: { $regex: `^${escaped}$`, $options: 'i' } }).limit(5)) as IPickerUser[];
  }
  if (matches.length <= 1) return matches[0] ?? null;
  const pickers = matches.filter((m) => m.workforceRole === 'picker');
  if (pickers.length === 1) return pickers[0];
  if (pickers.length > 1) {
    logger.warn('[HSD Access] Email maps to multiple Picker accounts', {
      pickerIds: pickers.map((p) => String(p._id)),
    });
    throw hsdAccessError(HSD_ACCESS_CODE.IDENTITY_CONFLICT);
  }
  return matches[0];
}

/** Pre-OTP gate: refuse to send an OTP to identities that can never use HSD. */
export async function assertHsdLoginAllowed(identity: HsdLoginIdentity): Promise<void> {
  const picker = await findPickerAccount(identity);
  const denial = evaluateHsdEligibility(picker);
  if (denial) throw hsdAccessError(denial);
}

async function findPickerLinkedTo(hhdUserId: mongoose.Types.ObjectId | string): Promise<IPickerUser[]> {
  return (await PickerUser.find({ hhdUserId: new mongoose.Types.ObjectId(String(hhdUserId)) }).limit(2)) as IPickerUser[];
}

/**
 * Keep the device account's identity copy in line with the Picker account.
 * A duplicate HSD row left over from the old per-channel auto-create (not
 * linked to any picker) releases the phone/email it holds.
 */
async function syncHhdIdentity(hhd: IHHDUser, picker: IPickerUser): Promise<void> {
  const phone = pickerRealPhone(picker);
  const email = normalizeHsdEmail(picker.email);
  const name = picker.name?.trim();

  if (name && hhd.name !== name) hhd.name = name;

  const claim = async (field: 'mobile' | 'email', value: string | null) => {
    if ((hhd[field] ?? null) === value) return;
    if (!value) {
      hhd.set(field, undefined);
      return;
    }
    const holder = await HHDUser.findOne({ [field]: value, _id: { $ne: hhd._id } });
    if (holder) {
      const holderLinks = await findPickerLinkedTo(holder._id as mongoose.Types.ObjectId);
      const linkedElsewhere = holderLinks.some((p) => String(p._id) !== String(picker._id));
      if (linkedElsewhere) {
        logger.warn('[HSD Access] Identity field held by another linked HSD account; not copied', {
          field,
          hhdUserId: String(hhd._id),
          holderId: String(holder._id),
        });
        return;
      }
      holder.set(field, undefined);
      await holder.save();
      logger.warn('[HSD Access] Released identity field from duplicate HSD account', {
        field,
        from: String(holder._id),
        to: String(hhd._id),
      });
    }
    hhd.set(field, value);
  };

  await claim('mobile', phone);
  await claim('email', email);
}

export async function refreshHhdIdentity(hhd: IHHDUser, picker: IPickerUser): Promise<void> {
  await syncHhdIdentity(hhd, picker);
  if (hhd.isModified()) await hhd.save();
}

/**
 * Resolve (and link / provision) the HSD device account for an eligible
 * Picker. Resolution order: explicit `picker_users.hhdUserId` link, then an
 * existing HSD row matching the picker's phone, then one matching the email.
 */
export async function resolveHhdAccountForPicker(picker: IPickerUser): Promise<IHHDUser> {
  const denial = evaluateHsdEligibility(picker);
  if (denial) throw hsdAccessError(denial);

  let hhd: IHHDUser | null = picker.hhdUserId
    ? ((await HHDUser.findById(picker.hhdUserId)) as IHHDUser | null)
    : null;

  if (!hhd) {
    const phone = pickerRealPhone(picker);
    const email = normalizeHsdEmail(picker.email);
    const or: Record<string, string>[] = [];
    if (phone) or.push({ mobile: phone });
    if (email) or.push({ email });
    const candidates = or.length ? ((await HHDUser.find({ $or: or })) as IHHDUser[]) : [];
    const ordered = [
      ...candidates.filter((c) => phone && c.mobile === phone),
      ...candidates.filter((c) => !(phone && c.mobile === phone)),
    ];
    for (const candidate of ordered) {
      const links = await findPickerLinkedTo(candidate._id as mongoose.Types.ObjectId);
      if (links.every((p) => String(p._id) === String(picker._id))) {
        hhd = candidate;
        break;
      }
    }
  }

  if (hhd) {
    const others = (await findPickerLinkedTo(hhd._id as mongoose.Types.ObjectId)).filter(
      (p) => String(p._id) !== String(picker._id),
    );
    if (others.length) throw hsdAccessError(HSD_ACCESS_CODE.IDENTITY_CONFLICT);
    const hhdDenial = evaluateHsdEligibility(picker, hhd);
    if (hhdDenial) throw hsdAccessError(hhdDenial);
  } else {
    hhd = new HHDUser({ role: USER_ROLE.PICKER, isActive: true }) as IHHDUser;
  }

  await syncHhdIdentity(hhd, picker);
  await hhd.save();

  if (!picker.hhdUserId || String(picker.hhdUserId) !== String(hhd._id)) {
    await PickerUser.updateOne({ _id: picker._id }, { $set: { hhdUserId: hhd._id } });
    picker.hhdUserId = hhd._id as mongoose.Types.ObjectId;
  }
  return hhd;
}

/**
 * Loads the Picker account linked to an HSD account and enforces eligibility.
 * Used on every protected request, token refresh and socket connection so a
 * picker who is later made a rider / suspended loses access immediately.
 */
export async function loadEligiblePicker(hhd: HhdAccountFacts & { _id?: unknown }): Promise<IPickerUser> {
  const links = await findPickerLinkedTo(String(hhd._id));
  if (links.length > 1) throw hsdAccessError(HSD_ACCESS_CODE.IDENTITY_CONFLICT);
  const picker = links[0] ?? null;
  const denial = evaluateHsdEligibility(picker, hhd);
  if (denial) throw hsdAccessError(denial);
  return picker as IPickerUser;
}

export interface HsdJwtPayload {
  id: string;
  sid?: string;
  typ?: string;
  role?: string;
}

function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    logger.error('[HSD Access] JWT_SECRET is not configured');
    throw new AppError('Authentication service misconfigured', 500, 'INTERNAL_ERROR');
  }
  return secret;
}

export interface VerifiedHsdSession {
  user: IHHDUser;
  picker: IPickerUser;
}

/**
 * Full HSD access-token check: signature, `typ=hhd` audience, account exists
 * and is active, session binding (`sid`), then Picker eligibility.
 */
export async function verifyHsdAccessToken(token: string): Promise<VerifiedHsdSession> {
  let decoded: HsdJwtPayload;
  try {
    decoded = jwt.verify(token, requireJwtSecret()) as HsdJwtPayload;
  } catch (err) {
    if ((err as Error).name === 'TokenExpiredError') {
      throw new AppError('Session expired. Please sign in again.', 401, 'SESSION_EXPIRED');
    }
    throw new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED');
  }

  if (String(decoded.typ || '').toLowerCase() !== 'hhd' || !decoded.id) {
    throw new AppError('Wrong token audience for HSD APIs', 401, 'AUTH_WRONG_AUDIENCE');
  }
  if (!mongoose.Types.ObjectId.isValid(decoded.id)) {
    throw new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED');
  }

  const user = (await HHDUser.findById(decoded.id).select('-password')) as IHHDUser | null;
  if (!user) {
    throw new AppError('Session expired. Please sign in again.', 401, 'SESSION_EXPIRED');
  }
  if (!user.sessionToken || !decoded.sid || decoded.sid !== user.sessionToken) {
    throw new AppError('Session expired. Please log in again.', 401, 'AUTH_SESSION_EXPIRED');
  }
  const picker = await loadEligiblePicker(user);
  return { user, picker };
}

/**
 * Starts a fresh HSD session: new `sid`, and every older refresh token for the
 * account is revoked so a previous device cannot silently refresh back in.
 */
export async function beginHsdSession(user: IHHDUser, deviceId?: string): Promise<void> {
  user.lastLogin = new Date();
  if (deviceId) user.deviceId = deviceId;
  user.sessionToken = crypto.randomUUID();
  await user.save();
  await HHDRefreshToken.updateMany(
    { userId: user._id, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
}

/** Profile view returned by /auth/verify-otp, /auth/me and /users/profile. */
export function buildHsdProfile(user: IHHDUser, picker: IPickerUser): Record<string, unknown> {
  const phone = pickerRealPhone(picker);
  return {
    id: String(user._id),
    pickerId: String(picker._id),
    name: picker.name?.trim() || null,
    mobile: phone,
    phone,
    email: normalizeHsdEmail(picker.email),
    role: USER_ROLE.PICKER,
    workforceRole: picker.workforceRole ?? null,
    status: picker.status,
    warehouse: user.warehouse ?? null,
    darkstore: user.darkstore || user.warehouse || null,
    deviceId: user.deviceId ?? null,
    isActive: user.isActive !== false,
    lastLogin: user.lastLogin ?? null,
    shift: user.shift ?? null,
  };
}
