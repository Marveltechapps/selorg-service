import type { Request } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { PickerActionLog, PickerUser } from '../picker/picker.models';
import { assertDarkStoreAccess, darkStoreStaffFilter } from '../admin/staff-scope';
import { HHDUser } from './hhd.models';

export type PickerHhdLinkResult = {
  pickerId: string;
  hhdUserId: string | null;
  hhdName: string | null;
  hhdMobile: string | null;
  previousHhdUserId: string | null;
};

/**
 * Fields that locate an HSD operator for store-scoped admins.
 * Operator store is written to `darkstore` / `warehouse`; `hubKey` is optional/legacy.
 * Used by linkable-operator list — keep list and this helper in sync.
 */
export const HHD_OPERATOR_SCOPE_FIELDS = ['hubKey', 'darkstore', 'warehouse'] as const;

/** Store-scope filter for HSD operators (null = network-wide / unrestricted). */
export async function scopeFilterForHhdOperators(req: Request): Promise<Record<string, unknown> | null> {
  return darkStoreStaffFilter(req, [...HHD_OPERATOR_SCOPE_FIELDS]);
}

/** Admin id from dashboard JWT (`authenticateAdmin` sets `req.user.userId`, not `_id`). */
export function actorAdminId(req: Request): string | undefined {
  const user = req.user as { userId?: unknown; id?: unknown; _id?: unknown } | undefined;
  const raw = user?.userId ?? user?.id ?? user?._id
    ?? (req as { admin?: { _id?: unknown; userId?: unknown } }).admin?.userId
    ?? (req as { admin?: { _id?: unknown } }).admin?._id;
  return raw != null && String(raw) ? String(raw) : undefined;
}

/** Same audit rows as POST …/link-hhd and DELETE unlink — one success entry per call. */
export function logPickerHhdLinkAudit(
  req: Request,
  pickerId: string,
  result: PickerHhdLinkResult,
): void {
  const adminId = actorAdminId(req);
  const action = result.hhdUserId ? 'HHD_LINKED' : 'HHD_UNLINKED';
  const details = result.hhdUserId
    ? { hhdUserId: result.hhdUserId, previousHhdUserId: result.previousHhdUserId }
    : { previousHhdUserId: result.previousHhdUserId };
  PickerActionLog.create({
    userId: new mongoose.Types.ObjectId(pickerId),
    action,
    details: { ...details, adminId },
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  }).catch(() => { /* non-blocking */ });
}

/**
 * Shared HSD↔picker link (and unlink when `hhdUserId` is null).
 * Used by dashboard POST …/link-hhd and PUT /admin/hhd/picker-users/:id/link.
 */
export async function applyPickerHhdLink(
  req: Request,
  pickerId: string,
  hhdUserId: string | null | undefined,
): Promise<PickerHhdLinkResult> {
  if (!mongoose.isValidObjectId(pickerId)) {
    throw new AppError('Invalid picker id', 400, 'BAD_REQUEST');
  }

  const picker = await PickerUser.findById(pickerId)
    .select('workforceRole currentLocationId hhdUserId name')
    .lean() as {
    workforceRole?: string;
    currentLocationId?: string;
    hhdUserId?: unknown;
    name?: string;
  } | null;

  if (!picker || picker.workforceRole === 'rider') {
    throw new AppError('Picker not found', 404, 'NOT_FOUND');
  }
  await assertDarkStoreAccess(req, picker.currentLocationId);

  const previousHhdUserId = picker.hhdUserId ? String(picker.hhdUserId) : null;

  if (hhdUserId === null || hhdUserId === undefined || hhdUserId === '') {
    await PickerUser.findByIdAndUpdate(pickerId, { $unset: { hhdUserId: 1 } });
    if (previousHhdUserId) {
      const { refreshHhdHub } = await import('../../realtime/orderRealtime');
      void refreshHhdHub(previousHhdUserId).catch(() => undefined);
    }
    return {
      pickerId,
      hhdUserId: null,
      hhdName: null,
      hhdMobile: null,
      previousHhdUserId,
    };
  }

  if (!mongoose.isValidObjectId(hhdUserId)) {
    throw new AppError('hhdUserId must be a valid ObjectId', 400, 'VALIDATION_ERROR');
  }

  const hhd = await HHDUser.findById(hhdUserId)
    .select('name mobile isActive hubKey darkstore warehouse')
    .lean() as {
    name?: string;
    mobile?: string;
    isActive?: boolean;
    hubKey?: string | null;
    darkstore?: string | null;
    warehouse?: string | null;
  } | null;

  if (!hhd) {
    throw new AppError('HSD operator not found', 404, 'NOT_FOUND');
  }
  if (hhd.isActive === false) {
    throw new AppError('HSD operator account is inactive', 409, 'USER_INACTIVE');
  }

  // Separate from the picker location check — ANY-arg OR must not mask a foreign HSD store.
  await assertDarkStoreAccess(req, hhd.hubKey, hhd.darkstore, hhd.warehouse);

  const conflict = await PickerUser.findOne({
    _id: { $ne: pickerId },
    hhdUserId: new mongoose.Types.ObjectId(hhdUserId),
  })
    .select('_id name')
    .lean() as { _id: unknown; name?: string } | null;

  if (conflict) {
    throw new AppError(
      `This HSD operator is already linked to ${conflict.name || 'another picker'}`,
      409,
      'HHD_ALREADY_LINKED',
    );
  }

  const updated = await PickerUser.findByIdAndUpdate(
    pickerId,
    { $set: { hhdUserId: new mongoose.Types.ObjectId(hhdUserId) } },
    { new: true },
  )
    .select('_id hhdUserId')
    .lean();

  if (!updated) {
    throw new AppError('Picker not found', 404, 'NOT_FOUND');
  }

  const { refreshHhdHub } = await import('../../realtime/orderRealtime');
  void refreshHhdHub(hhdUserId).catch(() => undefined);
  if (previousHhdUserId && previousHhdUserId !== hhdUserId) {
    void refreshHhdHub(previousHhdUserId).catch(() => undefined);
  }

  return {
    pickerId,
    hhdUserId,
    hhdName: hhd.name || null,
    hhdMobile: hhd.mobile || null,
    previousHhdUserId,
  };
}