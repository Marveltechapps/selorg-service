import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { HHDNotification } from './hhd.models';
import { mapNotificationView } from './hhd.notification.service';

function requireUserId(req: Request): mongoose.Types.ObjectId {
  const userId = req.hhdUser?.id;
  if (!userId) {
    throw new AppError('User ID is required', 401, 'AUTH_REQUIRED');
  }
  return new mongoose.Types.ObjectId(userId);
}

/**
 * GET /notifications
 * Query: { page?, limit? } — newest first, with the unread count for the badge.
 */
export async function listNotifications(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireUserId(req);
    const page = Math.max(1, parseInt(String(req.query.page ?? 1), 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? 20), 10) || 20));

    const [rows, total, unreadCount] = await Promise.all([
      HHDNotification.find({ userId })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      HHDNotification.countDocuments({ userId }),
      HHDNotification.countDocuments({ userId, readAt: null }),
    ]);

    res.status(200).json(
      ResponseFormatter.success({
        items: rows.map((n) => mapNotificationView(n)),
        unreadCount,
        page,
        hasNextPage: page * limit < total,
      }),
    );
  } catch (error) {
    next(error);
  }
}

/** PUT /notifications/:id/read */
export async function markNotificationRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireUserId(req);
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return next(new AppError('Notification id is invalid', 400, 'VALIDATION_ERROR'));
    }
    const doc = await HHDNotification.findOneAndUpdate(
      { _id: id, userId },
      [{ $set: { readAt: { $ifNull: ['$readAt', '$$NOW'] } } }],
      { new: true },
    ).lean();
    if (!doc) {
      return next(new AppError('Notification not found', 404, 'NOT_FOUND'));
    }
    res.status(200).json(ResponseFormatter.success(mapNotificationView(doc)));
  } catch (error) {
    next(error);
  }
}

/** PUT /notifications/read-all */
export async function markAllNotificationsRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireUserId(req);
    const result = await HHDNotification.updateMany({ userId, readAt: null }, { $set: { readAt: new Date() } });
    res.status(200).json(ResponseFormatter.success({ updated: result.modifiedCount }));
  } catch (error) {
    next(error);
  }
}
