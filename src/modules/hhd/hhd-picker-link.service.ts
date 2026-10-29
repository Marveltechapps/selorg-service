import type { Request } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { PickerActionLog, PickerUser } from '../picker/picker.models';
import { assertDarkStoreAccess } from '../admin/staff-scope';
import { HHDUser } from './hhd.models';

export type PickerHhdLinkResult = {
  pickerId: string;
  hhdUserId: string | null;
  hhdName: string | null;
  hhdMobile: string | null;
  previousHhdUserId: string | null;
};

/** Same audit rows as POST …/link-hhd and DELETE unlink — one success entry per call. */
export function logPickerHhdLinkAudit(
  req: Request,
  pickerId: string,
  result: PickerHhdLinkResult,
): void {
  const adminId = (req as { admin?: { _id?: unknown }; user?: { _id?: unknown } }).admin?._id
    || (req as { user?: { _id?: unknown } }).user?._id;
  const action = result.hhdUserId ? 'HHD_LINKED' : 'HHD_UNLINKED';
  const details = result.hhdUserId
    ? { hhdUserId: result.hhdUserId, previousHhdUserId: result.previousHhdUserId }
    : { previousHhdUserId: result.previousHhdUserId };
  PickerActionLog.create({
    userId: new mongoose.Types.ObjectId(pickerId),
    action,
    details: { ...details, adminId: adminId ? String(adminId) : undefined },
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

  return {
    pickerId,
    hhdUserId,
    hhdName: hhd.name || null,
    hhdMobile: hhd.mobile || null,
    previousHhdUserId,
  };
}