import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { HHDTask } from './hhd.models';
import { TASK_STATUS } from './hhd.constants';

function formatSub(task: InstanceType<typeof HHDTask> | Record<string, unknown>): string {
  const t = task as Record<string, unknown>;
  if (typeof t.description === 'string' && t.description) return t.description;
  if (typeof t.orderId === 'string' && t.orderId) return `Order: ${t.orderId}`;
  return typeof t.status === 'string' ? t.status : 'pending';
}

/**
 * GET /tasks
 * Returns tasks assigned to the authenticated HHD user.
 */
export async function getTasks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) return next(new AppError('Unauthorized', 401, 'AUTH_REQUIRED'));

    const tasks = await HHDTask.find({ userId: new mongoose.Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .lean();

    const data = tasks.map(t => ({
      id: (t._id as { toString(): string }).toString(),
      title: t.title,
      sub: formatSub(t as unknown as Record<string, unknown>),
      done: t.status === TASK_STATUS.COMPLETED,
    }));

    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /tasks/:taskId
 * Body: { done: boolean }
 * Marks a task completed or reverts it to pending.
 */
export async function updateTask(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) return next(new AppError('Unauthorized', 401, 'AUTH_REQUIRED'));

    const { taskId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return next(new AppError('Invalid task ID', 400, 'INVALID_ID'));
    }

    const { done } = req.body as { done?: boolean };

    const task = await HHDTask.findOne({
      _id: new mongoose.Types.ObjectId(taskId),
      userId: new mongoose.Types.ObjectId(userId),
    });

    if (!task) return next(new AppError('Task not found', 404, 'NOT_FOUND'));

    if (done !== undefined) {
      task.status = done ? TASK_STATUS.COMPLETED : TASK_STATUS.PENDING;
      task.completedAt = done ? new Date() : undefined;
    }

    await task.save();
    res.status(200).json({ success: true, data: { ok: true } });
  } catch (error) {
    next(error);
  }
}
