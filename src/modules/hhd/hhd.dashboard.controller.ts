import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { HHDUser, HHDOrder, HHDCompletedOrder, IHHDCompletedOrder } from './hhd.models';
import { ORDER_STATUS } from './hhd.constants';
import { accuracyPercent, summarizePickTiming } from './hhd.metrics';
import { hubDayStart, hubDayEnd } from '../picker/picker.format';

const ACTIVE_STATUSES = [
  ORDER_STATUS.RECEIVED,
  ORDER_STATUS.BAG_SCANNED,
  ORDER_STATUS.PICKING,
  ORDER_STATUS.PHOTO_VERIFIED,
];

function parseShiftHour(hhmm?: string, fallback = 9): number {
  if (!hhmm || !/^\d{1,2}:\d{2}$/.test(hhmm)) return fallback;
  return parseInt(hhmm.split(':')[0], 10);
}

/**
 * GET /dashboard
 */
export async function getDashboard(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User not authenticated', 401, 'AUTH_REQUIRED'));
    }

    const user = await HHDUser.findById(userId).select('-password').lean();
    if (!user) {
      return next(new AppError('User not found', 404, 'NOT_FOUND'));
    }

    const lastLogin = user.lastLogin ? new Date(user.lastLogin) : null;
    const connectionStatus =
      lastLogin && Date.now() - lastLogin.getTime() <= 2 * 60 * 1000 ? 'online' : 'offline';

    await HHDUser.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { lastLogin: new Date() } },
    ).catch(() => {});

    const now = new Date();

    const todayCompletedOrders: IHHDCompletedOrder[] = await HHDCompletedOrder.find({
      userId: new mongoose.Types.ObjectId(userId),
      completedAt: { $gte: hubDayStart(now), $lte: hubDayEnd(now) },
    }).lean();

    const todayCompleted = todayCompletedOrders.length;
    const timing = summarizePickTiming(todayCompletedOrders);
    const averagePickTimeSeconds = timing.averagePickTimeSeconds ?? 0;
    const slaCompliance = timing.slaCompliance;
    // HSD contract: accuracy is a number; 100 until the picker has scanned anything.
    const accuracy = accuracyPercent(user.accuracyStats) ?? 100;

    const activeOrder = await HHDOrder.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      status: { $in: ACTIVE_STATUSES },
    })
      .sort({ updatedAt: -1 })
      .lean();

    let statusCurrent = 'waiting';
    if (activeOrder) {
      statusCurrent =
        activeOrder.status === ORDER_STATUS.PICKING ||
        activeOrder.status === ORDER_STATUS.BAG_SCANNED ||
        activeOrder.status === ORDER_STATUS.PHOTO_VERIFIED
          ? activeOrder.status === ORDER_STATUS.PICKING
            ? 'picking'
            : activeOrder.status
          : 'assigned';
    }

    const userShift = user.shift || {
      startTime: '09:00',
      endTime: '17:00',
      breakScheduled: '12:00-12:30',
      dailyTarget: 50,
      shiftTarget: 25,
    };
    const startHour = parseShiftHour(userShift.startTime, 9);
    const endHour = parseShiftHour(userShift.endTime, 17);
    const currentHour = now.getHours();
    const shiftLength = Math.max(1, endHour - startHour);

    const shift = {
      startTime: userShift.startTime || '09:00',
      endTime: userShift.endTime || '17:00',
      hoursWorked: Math.max(0, Math.min(shiftLength, currentHour - startHour)),
      remainingTime: Math.max(0, endHour - currentHour),
      breakScheduled: userShift.breakScheduled || '12:00-12:30',
    };

    const dashboardData = {
      user: {
        name: user.name ?? 'User',
        deviceId: user.deviceId ?? 'N/A',
        role: user.role,
      },
      goals: {
        dailyTarget: userShift.dailyTarget ?? 50,
        shiftTarget: userShift.shiftTarget ?? 25,
        type: 'orders',
      },
      statistics: {
        todayCompleted,
        accuracyPercent: accuracy,
        averagePickTimeSeconds,
        slaCompliance,
      },
      status: {
        current: statusCurrent,
        assignmentMode: 'auto',
        connectionStatus,
        nextOrderETA: null,
        queuePosition: null,
      },
      shift,
      notifications: [],
    };

    res.status(200).json(ResponseFormatter.success(dashboardData));
  } catch (error) {
    next(error);
  }
}
