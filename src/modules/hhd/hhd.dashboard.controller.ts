import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { HHDUser, HHDOrder, HHDCompletedOrder, IHHDCompletedOrder } from './hhd.models';

/**
 * GET /dashboard
 * Returns dashboard data for the HHD homepage.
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

    // Treat dashboard fetch as activity: update lastLogin
    await HHDUser.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { lastLogin: new Date() } },
    ).catch(() => {});

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    const todayCompletedOrders: IHHDCompletedOrder[] = await HHDCompletedOrder.find({
      userId: new mongoose.Types.ObjectId(userId),
      completedAt: { $gte: startOfDay, $lte: endOfDay },
    }).lean();

    const todayCompleted = todayCompletedOrders.length;

    // Average pick time (seconds)
    let totalPickTimeSeconds = 0;
    let validPickTimeCount = 0;

    for (const order of todayCompletedOrders) {
      let pickTimeSeconds: number | null = null;

      if (order.startedAt && order.completedAt) {
        const startTime = new Date(order.startedAt).getTime();
        const completedTime = new Date(order.completedAt).getTime();
        pickTimeSeconds = Math.round((completedTime - startTime) / 1000);
      } else if (order.pickTime && order.pickTime > 0) {
        pickTimeSeconds = Math.round(order.pickTime * 60);
      }

      if (pickTimeSeconds !== null && pickTimeSeconds > 0) {
        totalPickTimeSeconds += pickTimeSeconds;
        validPickTimeCount++;
      }
    }

    const averagePickTimeSeconds =
      validPickTimeCount > 0 ? Math.round(totalPickTimeSeconds / validPickTimeCount) : 0;

    // SLA compliance
    let slaCompliantOrders = 0;
    for (const order of todayCompletedOrders) {
      if (!order.targetTime || !order.startedAt || !order.completedAt) {
        slaCompliantOrders++;
        continue;
      }

      let pickTimeSeconds: number | null = null;
      if (order.startedAt && order.completedAt) {
        pickTimeSeconds = Math.round(
          (new Date(order.completedAt).getTime() - new Date(order.startedAt).getTime()) / 1000,
        );
      } else if (order.pickTime && order.pickTime > 0) {
        pickTimeSeconds = Math.round(order.pickTime * 60);
      }

      if (pickTimeSeconds === null) {
        slaCompliantOrders++;
        continue;
      }

      const targetTimeSeconds = order.targetTime * 60;
      if (pickTimeSeconds <= targetTimeSeconds) slaCompliantOrders++;
    }

    const slaCompliance =
      todayCompleted > 0 ? Math.round((slaCompliantOrders / todayCompleted) * 100) : 100;

    const activeOrder = await HHDOrder.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      status: { $in: ['assigned', 'picking'] },
    }).lean();

    let status = 'waiting';
    if (activeOrder) {
      status = activeOrder.status === 'picking' ? 'picking' : 'assigned';
    }

    const currentHour = now.getHours();
    const shift = {
      startTime: '09:00',
      endTime: '17:00',
      hoursWorked: Math.max(0, Math.min(8, currentHour - 9)),
      remainingTime: Math.max(0, 17 - currentHour),
      breakScheduled: '12:00-12:30',
    };

    const dashboardData = {
      user: {
        name: user.name ?? 'User',
        deviceId: user.deviceId ?? 'N/A',
        role: user.role,
      },
      goals: {
        dailyTarget: 50,
        shiftTarget: 25,
        type: 'orders',
      },
      statistics: {
        todayCompleted,
        accuracyPercent: 100,
        averagePickTimeSeconds,
        slaCompliance,
      },
      status: {
        current: status,
        assignmentMode: 'auto',
        connectionStatus: 'online',
        nextOrderETA: null,
        queuePosition: null,
      },
      shift,
      notifications: [],
    };

    res.status(200).json({ success: true, data: dashboardData });
  } catch (error) {
    next(error);
  }
}
