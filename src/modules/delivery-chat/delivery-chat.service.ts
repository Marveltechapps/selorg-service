import { randomUUID } from 'crypto';
import { DeliveryMessage } from './delivery-chat.model';
import { Order } from '../orders/order.model';
import { getIO } from '../../services/realtime.service';

export interface DeliveryMessageDto {
  messageId: string;
  orderId: string;
  senderType: 'rider' | 'customer';
  senderId: string;
  body: string;
  createdAt: Date;
}

function toDto(doc: Record<string, unknown>): DeliveryMessageDto {
  return {
    messageId: doc.messageId as string,
    orderId: doc.orderId as string,
    senderType: doc.senderType as 'rider' | 'customer',
    senderId: doc.senderId as string,
    body: doc.body as string,
    createdAt: doc.createdAt as Date,
  };
}

export async function listMessages(
  orderId: string,
  opts: { limit?: number; before?: string } = {},
): Promise<DeliveryMessageDto[]> {
  const { limit = 50, before } = opts;
  const q: Record<string, unknown> = { orderId };
  if (before) q.createdAt = { $lt: new Date(before) };

  const rows = await DeliveryMessage.find(q as Parameters<typeof DeliveryMessage.find>[0])
    .sort({ createdAt: -1 })
    .limit(Math.min(limit, 100))
    .lean();

  return (rows as unknown as Record<string, unknown>[]).reverse().map(toDto);
}

export async function sendMessage(params: {
  orderId: string;
  senderType: 'rider' | 'customer';
  senderId: string;
  body: string;
  clientMessageId?: string | null;
}): Promise<{ message: DeliveryMessageDto; duplicate: boolean }> {
  const { orderId, senderType, senderId, body, clientMessageId } = params;

  const text = String(body || '').trim();
  if (!text) throw new Error('Message body is required');

  if (clientMessageId) {
    const existing = await DeliveryMessage.findOne({ orderId, clientMessageId }).lean();
    if (existing) {
      return { message: toDto(existing as unknown as Record<string, unknown>), duplicate: true };
    }
  }

  const created = await DeliveryMessage.create({
    messageId: `dm-${randomUUID()}`,
    orderId,
    senderType,
    senderId,
    body: text,
    clientMessageId: clientMessageId || null,
  });

  const dto = toDto(created.toObject() as unknown as Record<string, unknown>);

  const io = getIO();
  if (io) {
    // Emit to the order room (customer listens here via order:subscribe).
    io.to(`order:${orderId}`).emit('chat:message', dto);

    // For customer messages, also push to the rider's personal room.
    if (senderType === 'customer') {
      try {
        const order = await Order.findOne({
          $or: [{ _id: orderId }, { orderNumber: orderId }],
        }).select('pickerId riderId').lean() as Record<string, unknown> | null;
        const riderId = (order?.pickerId || order?.riderId) as string | undefined;
        if (riderId) {
          io.to(`rider:${riderId}`).emit('chat:message', dto);
        }
      } catch {
        // non-critical — message was saved, emit best-effort
      }
    }
  }

  return { message: dto, duplicate: false };
}
