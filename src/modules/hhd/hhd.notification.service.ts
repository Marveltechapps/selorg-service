import mongoose from 'mongoose';
import { logger } from '../../utils/logger';
import { orderRealtime } from '../../realtime/orderRealtime';
import { HHDNotification, IHHDNotification, HHDNotificationType } from './hhd.models';

export type HhdAssignmentEventKind =
  | 'assigned'
  | 'expired'
  | 'released'
  | 'cancelled'
  | 'completed';

export interface HhdNotificationView {
  id: string;
  type: HHDNotificationType;
  title: string;
  body: string;
  orderId: string | null;
  taskId: string | null;
  read: boolean;
  at: string;
}

export function mapNotificationView(n: Pick<IHHDNotification, 'type' | 'title' | 'body' | 'orderId' | 'taskId' | 'readAt' | 'createdAt'> & { _id: unknown }): HhdNotificationView {
  return {
    id: String(n._id),
    type: n.type,
    title: n.title,
    body: n.body,
    orderId: n.orderId ?? null,
    taskId: n.taskId ? String(n.taskId) : null,
    read: Boolean(n.readAt),
    at: new Date(n.createdAt).toISOString(),
  };
}

/**
 * Targeted assignment lifecycle event for one HSD user room (`hhd:<userId>`).
 * Safe no-op when realtime is not initialised or the user id is invalid.
 */
export function emitHhdAssignmentEvent(
  userId: unknown,
  kind: HhdAssignmentEventKind,
  body: { orderId: string; orderNumber?: string; reason?: string; status?: string },
): void {
  if (!userId || !body?.orderId) return;
  const id = String(userId);
  if (!mongoose.isValidObjectId(id)) return;
  try {
    orderRealtime.notifyHhdUser(id, `assignment:${kind}`, {
      orderId: body.orderId,
      orderNumber: body.orderNumber || body.orderId,
      reason: body.reason || null,
      status: body.status || kind,
      at: new Date().toISOString(),
    });
  } catch (err) {
    logger.warn('[HHD] assignment socket emit failed', {
      error: (err as Error).message,
      kind,
      orderId: body.orderId,
    });
  }
}

/**
 * Persist an inbox row for a handheld user and push it to their open sockets.
 * Never throws: a failed notification must not fail the assignment that caused it.
 */
export async function notifyHhdUser(
  userId: unknown,
  input: { type: HHDNotificationType; title: string; body: string; orderId?: string; taskId?: unknown },
): Promise<void> {
  if (!userId || !mongoose.isValidObjectId(String(userId))) return;
  try {
    const doc = await HHDNotification.create({
      userId: new mongoose.Types.ObjectId(String(userId)),
      type: input.type,
      title: input.title.slice(0, 120),
      body: input.body.slice(0, 500),
      orderId: input.orderId,
      taskId: input.taskId && mongoose.isValidObjectId(String(input.taskId)) ? input.taskId : undefined,
    });
    orderRealtime.notifyHhdUser(String(userId), 'notification:new', { ...mapNotificationView(doc) });
  } catch (err) {
    logger.warn('[HHD] notification failed', { error: (err as Error).message, type: input.type });
  }
}

export async function notifyHhdOrderAssignment(
  orderId: string,
  toUserId: unknown,
  fromUserId?: unknown,
): Promise<void> {
  emitHhdAssignmentEvent(toUserId, 'assigned', { orderId, status: 'assigned' });
  await notifyHhdUser(toUserId, {
    type: 'order_assigned',
    title: 'New order to pick',
    body: `Order ${orderId} has been assigned to you.`,
    orderId,
  });
  if (fromUserId && String(fromUserId) !== String(toUserId)) {
    emitHhdAssignmentEvent(fromUserId, 'released', {
      orderId,
      reason: 'reassigned',
      status: 'released',
    });
    await notifyHhdUser(fromUserId, {
      type: 'order_reassigned',
      title: 'Order reassigned',
      body: `Order ${orderId} has been moved to another picker.`,
      orderId,
    });
  }
}
