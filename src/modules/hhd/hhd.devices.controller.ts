import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { PickerUser, PickerDevice } from '../picker/picker.models';

/**
 * GET /devices/current
 * Returns the deviceId assigned to the logged-in HHD user.
 * Resolves: HHDUser → PickerUser (hhdUserId) → PickerDevice (assignedTo, status=assigned).
 */
export async function getCurrentDevice(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const hhdUserId = req.hhdUser?.id;
    if (!hhdUserId) {
      res.status(401).json({ success: false, message: 'Unauthorized' });
      return;
    }

    const pickerUser = await PickerUser.findOne({
      hhdUserId: new mongoose.Types.ObjectId(hhdUserId),
    })
      .select('_id')
      .lean();

    if (!pickerUser) {
      res.status(200).json({
        success: true,
        data: { deviceId: null, deviceAssigned: false },
      });
      return;
    }

    const device = await PickerDevice.findOne({
      assignedTo: (pickerUser as any)._id,
      status: 'assigned',
    })
      .select('deviceId')
      .lean();

    if (!device) {
      res.status(200).json({
        success: true,
        data: { deviceId: null, deviceAssigned: false },
      });
      return;
    }

    res.status(200).json({
      success: true,
      data: {
        deviceId: (device as any).deviceId,
        deviceAssigned: true,
      },
    });
  } catch (error) {
    next(error);
  }
}
