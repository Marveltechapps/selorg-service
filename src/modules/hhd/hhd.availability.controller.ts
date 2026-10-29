import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { PickerShiftAssignment, PickerUser } from '../picker/picker.models';
import { endShift, startShift } from '../picker/picker.shift.service';
import { isHhdUserOnShift } from './hhd.shift-assign';

type ShiftRow = {
  _id?: unknown;
  name?: string;
  startAt?: Date | null;
  endAt?: Date | null;
};

type LinkedPicker = {
  _id: mongoose.Types.ObjectId;
  name?: string;
  status?: string;
  isOnline?: boolean;
  onBreak?: boolean;
  workforceRole?: string;
};

type ShiftAssignmentRow = {
  shiftId?: ShiftRow | mongoose.Types.ObjectId | null;
};

function shiftSummary(shift: ShiftRow | null | undefined, shiftId: unknown) {
  if (!shift && !shiftId) return null;
  return {
    shiftId: String((shift as { _id?: unknown } | null)?._id || shiftId || ''),
    name: String(shift?.name || 'Shift'),
    startAt: shift?.startAt ? new Date(shift.startAt).toISOString() : '',
    endAt: shift?.endAt ? new Date(shift.endAt).toISOString() : '',
  };
}

function populatedShift(value: unknown): ShiftRow | null {
  if (!value || typeof value !== 'object') return null;
  return value as ShiftRow;
}

/** What the handheld shift card reads. Eligible matches the queue's on-shift rule. */
export async function buildHhdAvailability(hhdUserId: string) {
  const picker = (await PickerUser.findOne({ hhdUserId: new mongoose.Types.ObjectId(hhdUserId) })
    .select('_id name status isOnline onBreak workforceRole')
    .lean()) as LinkedPicker | null;

  if (!picker || picker.workforceRole === 'rider' || String(picker.status) !== 'ACTIVE') {
    return {
      eligible: false,
      code: 'NOT_LINKED',
      message: 'This handheld is not linked to an active picker. Ask a supervisor to link your account.',
      isOnline: false,
      onBreak: false,
      activeShift: null,
      startableShift: null,
    };
  }

  const [started, assigned] = (await Promise.all([
    PickerShiftAssignment.findOne({ userId: picker._id, status: 'STARTED' }).populate('shiftId').lean(),
    PickerShiftAssignment.findOne({ userId: picker._id, status: 'ASSIGNED' }).sort({ date: 1 }).populate('shiftId').lean(),
  ])) as [ShiftAssignmentRow | null, ShiftAssignmentRow | null];

  const startedShift = populatedShift(started?.shiftId);
  const assignedShift = populatedShift(assigned?.shiftId);
  const activeShift = started ? shiftSummary(startedShift, started.shiftId) : null;
  const startableShift = !started && assigned ? shiftSummary(assignedShift, assigned.shiftId) : null;
  const eligible = await isHhdUserOnShift(hhdUserId);

  let code: string | null = null;
  let message: string | null = null;
  if (!eligible) {
    if (!started && assigned) {
      code = 'SHIFT_NOT_STARTED';
      message = 'Your shift is booked. Start it here to receive orders.';
    } else if (!started) {
      code = 'NO_SHIFT';
      message = 'No shift is booked. Book a shift in the picker app, then start it here.';
    } else if (picker.onBreak) {
      code = 'ON_BREAK';
      message = 'You are on a break. End the break in the picker app to receive orders.';
    } else if (!picker.isOnline) {
      code = 'PICKER_OFFLINE';
      message = 'You are checked out. Start your shift to receive orders.';
    } else {
      code = 'NOT_ON_SHIFT';
      message = 'You are not available for orders right now.';
    }
  }

  return {
    eligible,
    code,
    message,
    isOnline: picker.isOnline === true,
    onBreak: picker.onBreak === true,
    activeShift,
    startableShift: eligible ? null : startableShift,
  };
}

function requireUserId(req: Request): string {
  const userId = req.hhdUser?.id;
  if (!userId) throw new AppError('User ID is required', 401, 'AUTH_REQUIRED');
  return userId;
}

export async function getAvailability(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const availability = await buildHhdAvailability(requireUserId(req));
    res.status(200).json(ResponseFormatter.success(availability));
  } catch (error) {
    next(error);
  }
}

export async function startAvailabilityShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const hhdUserId = requireUserId(req);
    const picker = (await PickerUser.findOne({ hhdUserId: new mongoose.Types.ObjectId(hhdUserId) })
      .select('_id status workforceRole isOnline')
      .lean()) as LinkedPicker | null;
    if (!picker || picker.workforceRole === 'rider' || String(picker.status) !== 'ACTIVE') {
      return next(new AppError('This handheld is not linked to an active picker.', 403, 'NOT_LINKED'));
    }

    const body = req.body as { latitude?: unknown; longitude?: unknown; mocked?: unknown };
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return next(new AppError('Location is required to start your shift.', 400, 'LOCATION_REQUIRED'));
    }
    const location = { latitude, longitude, mocked: body.mocked === true };

    const started = (await PickerShiftAssignment.findOne({ userId: picker._id, status: 'STARTED' }).select('shiftId').lean()) as ShiftAssignmentRow | null;
    const shiftId = started?.shiftId
      ? String(started.shiftId)
      : String(
          ((await PickerShiftAssignment.findOne({ userId: picker._id, status: 'ASSIGNED' })
            .sort({ date: 1 })
            .select('shiftId')
            .lean()) as ShiftAssignmentRow | null)?.shiftId || '',
        );
    if (!shiftId) {
      return next(
        new AppError('No shift is booked. Book a shift in the picker app, then start it here.', 404, 'NO_SHIFT'),
      );
    }
    // The hub comes from the booking. The handheld's GPS has to be inside that store.
    await startShift(String(picker._id), shiftId, location);
    const { refreshHhdHub } = await import('../../realtime/orderRealtime');
    void refreshHhdHub(hhdUserId);

    const availability = await buildHhdAvailability(hhdUserId);
    res.status(200).json(ResponseFormatter.success(availability, 'Shift started'));
  } catch (error) {
    next(error);
  }
}

export async function endAvailabilityShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const hhdUserId = requireUserId(req);
    const picker = (await PickerUser.findOne({ hhdUserId: new mongoose.Types.ObjectId(hhdUserId) }).select('_id').lean()) as LinkedPicker | null;
    if (!picker) {
      return next(new AppError('This handheld is not linked to an active picker.', 403, 'NOT_LINKED'));
    }
    const started = (await PickerShiftAssignment.findOne({ userId: picker._id, status: 'STARTED' }).select('shiftId').lean()) as ShiftAssignmentRow | null;
    if (!started?.shiftId) {
      return next(new AppError('No shift is running.', 404, 'SHIFT_NOT_STARTED'));
    }
    await endShift(String(picker._id), String(started.shiftId));
    const { refreshHhdHub } = await import('../../realtime/orderRealtime');
    void refreshHhdHub(hhdUserId);
    const availability = await buildHhdAvailability(hhdUserId);
    res.status(200).json(ResponseFormatter.success(availability, 'Shift ended'));
  } catch (error) {
    next(error);
  }
}
