import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { HHDUser } from './hhd.models';
import { PickerUser } from '../picker/picker.models';

/**
 * GET /users/profile
 * Returns the HHD user profile.
 * Query: { sync } - if "1" or "true", update lastLogin to mark presence.
 */
export async function getProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const touchPresence =
      req.query?.sync === '1' || req.query?.sync === 'true' || (req.query?.sync as unknown) === true;
    const userId = req.hhdUser?.id;

    const user = await HHDUser.findById(userId).select('-password').lean();
    if (!user) {
      return next(new AppError('User not found', 404, 'NOT_FOUND'));
    }

    if (touchPresence) {
      await HHDUser.updateOne({ _id: userId }, { $set: { lastLogin: new Date() } }).catch(() => {});
    }

    res.status(200).json({ success: true, data: user });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /users/profile
 * Body: { name, email, warehouse, mobile, deviceId }
 */
export async function updateProfile(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { name, email, warehouse, mobile, deviceId } = req.body as {
      name?: string;
      email?: string;
      warehouse?: string;
      mobile?: string;
      deviceId?: string;
    };

    const user = await HHDUser.findById(req.hhdUser?.id);
    if (!user) {
      return next(new AppError('User not found', 404, 'NOT_FOUND'));
    }

    if (name !== undefined) user.name = name;
    if (email !== undefined) user.email = email;
    if (warehouse !== undefined) user.warehouse = warehouse;
    if (mobile !== undefined) user.mobile = mobile;
    if (deviceId !== undefined) user.deviceId = deviceId;

    await user.save();
    res.status(200).json({ success: true, data: user });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /users/contract
 * Returns contract info from the linked PickerUser (read-only).
 */
export async function getContract(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerUser = await PickerUser.findOne({
      hhdUserId: new mongoose.Types.ObjectId(req.hhdUser?.id),
    })
      .select('contractInfo')
      .lean();
    res.status(200).json({ success: true, data: (pickerUser as any)?.contractInfo ?? {} });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /users/employment
 * Returns employment details from the linked PickerUser (read-only).
 */
export async function getEmployment(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const pickerUser = await PickerUser.findOne({
      hhdUserId: new mongoose.Types.ObjectId(req.hhdUser?.id),
    })
      .select('employment')
      .lean();
    res.status(200).json({ success: true, data: (pickerUser as any)?.employment ?? {} });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /users/linked-picker-profile
 * Returns the linked Picker profile for HHD device display.
 */
export async function getLinkedPickerProfile(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const pickerUser = await PickerUser.findOne({
      hhdUserId: new mongoose.Types.ObjectId(req.hhdUser?.id),
    })
      .select('name email phone status locationType contractInfo employment photoUri')
      .lean();

    if (!pickerUser) {
      res.status(200).json({ success: true, data: { linked: false, picker: null } });
      return;
    }

    res.status(200).json({
      success: true,
      data: {
        linked: true,
        picker: pickerUser,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /users/heartbeat
 * Keeps the picker's lastSeenAt updated so they appear AVAILABLE for auto-assignment.
 * Body: { deviceId, batteryLevel }
 */
export async function postHeartbeat(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const hhdUserId = req.hhdUser?.id;
    if (!hhdUserId) {
      return next(new AppError('Unauthorized', 401, 'AUTH_REQUIRED'));
    }

    const { deviceId: bodyDeviceId, batteryLevel } = req.body as {
      deviceId?: string;
      batteryLevel?: number;
    };

    const hhdUser = await HHDUser.findById(hhdUserId);
    if (!hhdUser) {
      return next(new AppError('User not found', 404, 'NOT_FOUND'));
    }

    const now = new Date();
    if (bodyDeviceId) hhdUser.deviceId = String(bodyDeviceId).trim();
    hhdUser.lastLogin = now;
    await hhdUser.save();

    // Update linked PickerUser.lastSeenAt if a link exists
    const pickerUser = await PickerUser.findOne({
      hhdUserId: new mongoose.Types.ObjectId(hhdUserId),
    });

    if (!pickerUser) {
      res.status(200).json({
        success: true,
        data: { lastSeenAt: null, linked: false, hsdDeviceOnline: false },
        message: 'No picker account for this mobile; heartbeat recorded on HHD only',
      });
      return;
    }

    pickerUser.lastSeenAt = now;
    if (batteryLevel !== undefined) pickerUser.batteryLevel = batteryLevel;
    await pickerUser.save();

    logger.info('[HHD Heartbeat] Picker presence updated', {
      hhdUserId,
      pickerUserId: (pickerUser._id as { toString(): string }).toString(),
    });

    res.status(200).json({
      success: true,
      data: {
        lastSeenAt: now,
        linked: true,
        deviceId: bodyDeviceId ?? hhdUser.deviceId ?? null,
        hsdDeviceOnline: false,
      },
    });
  } catch (error) {
    next(error);
  }
}
