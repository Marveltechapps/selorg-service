import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { HHDOrder } from './hhd.models';
import { ORDER_STATUS } from './hhd.constants';
import { startShift, endShift } from '../picker/picker.shift.service';
import { PickerUser } from '../picker/picker.models';
import { getPickerAvailability, PickerAvailability } from './hhd.availability.service';
import {
  ACTIVE_ASSIGNMENT_STATUSES,
  HSD_ASSIGNMENT_TTL_MINUTES,
  HSD_MAX_ACTIVE_ORDERS,
  countActiveAssignments,
  releaseUnstartedAssignments,
  runAssignmentCycle,
} from './hhd.assignment.service';

function requireUserId(req: Request): string {
  const userId = req.hhdUser?.id;
  if (!userId) throw new AppError('User ID is required', 401, 'AUTH_REQUIRED');
  return userId;
}

async function availabilityBody(userId: string, availability?: PickerAvailability) {
  const [av, activeCount] = await Promise.all([
    availability ? Promise.resolve(availability) : getPickerAvailability(userId),
    countActiveAssignments(userId),
  ]);
  return {
    ...av,
    activeCount,
    maxActive: HSD_MAX_ACTIVE_ORDERS,
    assignmentTtlMinutes: HSD_ASSIGNMENT_TTL_MINUTES,
  };
}

/** GET /availability — can this Picker receive orders now, and why not. */
export async function getAvailability(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireUserId(req);
    res.status(200).json(ResponseFormatter.success(await availabilityBody(userId)));
  } catch (error) {
    next(error);
  }
}

/**
 * POST /availability/shift/start — Body: { shiftId?, latitude?, longitude? }
 * Starts the caller's booked slot (the one running now when no id is given),
 * which puts the Picker online; the queue is filled before responding.
 */
export async function startHsdShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireUserId(req);
    const { shiftId, latitude, longitude } = req.body as {
      shiftId?: string;
      latitude?: number;
      longitude?: number;
    };
    const before = await getPickerAvailability(userId);
    if (!before.pickerId) {
      throw new AppError(before.message || 'Picker account not found', 403, before.code || 'HSD_ACCOUNT_NOT_FOUND');
    }

    if (!before.activeShift) {
      const target = shiftId || before.startableShift?.shiftId;
      if (!target || !mongoose.isValidObjectId(target)) {
        throw new AppError(
          'No booked shift is running right now. Book a shift slot to start receiving orders.',
          409,
          'NO_BOOKED_SHIFT',
        );
      }
      const location =
        typeof latitude === 'number' && typeof longitude === 'number' ? { latitude, longitude } : undefined;
      await startShift(before.pickerId, target, location);
    } else if (!before.isOnline) {
      // Shift already running (e.g. started from the Picker app, or the device
      // dropped offline): starting again only brings the Picker back online.
      await PickerUser.updateOne({ _id: before.pickerId }, { $set: { isOnline: true } });
    }

    const after = await getPickerAvailability(userId);
    if (after.eligible) await runAssignmentCycle({ hubKey: after.hubKey });
    res.status(200).json(ResponseFormatter.success(await availabilityBody(userId, after), 'Shift started'));
  } catch (error) {
    next(error);
  }
}

/**
 * POST /availability/shift/end
 * Refused while an accepted order is still open; orders not yet started go
 * back to the pool for other Pickers.
 */
export async function endHsdShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireUserId(req);
    const before = await getPickerAvailability(userId);
    if (!before.pickerId) {
      throw new AppError(before.message || 'Picker account not found', 403, before.code || 'HSD_ACCOUNT_NOT_FOUND');
    }

    const open = await HHDOrder.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      status: { $in: ACTIVE_ASSIGNMENT_STATUSES.filter((s) => s !== ORDER_STATUS.PENDING) },
    })
      .select('orderId')
      .lean();
    if (open) {
      throw new AppError(
        `Finish order ${open.orderId} before ending your shift.`,
        409,
        'ACTIVE_ORDER_IN_PROGRESS',
        { orderId: open.orderId },
      );
    }

    if (before.activeShift) {
      await endShift(before.pickerId, before.activeShift.shiftId);
    }
    const released = await releaseUnstartedAssignments(userId);
    res.status(200).json(
      ResponseFormatter.success({ ...(await availabilityBody(userId)), releasedOrderIds: released }, 'Shift ended'),
    );
  } catch (error) {
    next(error);
  }
}
