import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { DeliveryMessage } from './delivery-chat.model';
import { Order } from '../orders/order.model';
import { getIO } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';

/** True when this customer owns the order, looked up by id or order number. */
export async function customerOwnsOrder(userId: string, orderId: string): Promise<boolean> {
  if (!userId || !mongoose.isValidObjectId(userId)) return false;
  const key = String(orderId || '').trim();
  if (!key) return false;
  const or: Record<string, unknown>[] = [{ orderNumber: key }];
  if (mongoose.isValidObjectId(key)) or.push({ _id: key });
  const owned = await Order.exists({ $or: or, userId });
  return Boolean(owned);
}

export async function assertCustomerOwnsOrder(userId: string, orderId: string): Promise<void> {
  if (!(await customerOwnsOrder(userId, orderId))) {
    throw new AppError('Order not found', 404, 'NOT_FOUND');
  }
}

/** Order number and id, so a message saved under either key is still found. */
async function orderChatKeys(orderId: string): Promise<string[]> {
  const keys = new Set<string>([String(orderId || '').trim()].filter(Boolean));
  if (!keys.size) return [];
  const or: Record<string, unknown>[] = [{ orderNumber: orderId }];
  if (mongoose.isValidObjectId(orderId)) or.push({ _id: orderId });
  const order = await Order.findOne({ $or: or }).select('_id orderNumber').lean();
  if (order) {
    keys.add(String(order._id));
    if (order.orderNumber) keys.add(String(order.orderNumber));
  }
  return [...keys];
}

export interface DeliveryMessageDto {
  messageId: string;
  orderId: string;
  senderType: 'rider' | 'customer' | 'admin';
  senderId: string;
  senderName: string;
  body: string;
  createdAt: Date;
}

function senderLabel(senderType: string): string {
  if (senderType === 'rider') return 'Rider';
  if (senderType === 'admin') return 'Support';
  return 'Customer';
}

function toDto(doc: Record<string, unknown>): DeliveryMessageDto {
  const senderType = doc.senderType as DeliveryMessageDto['senderType'];
  return {
    messageId: doc.messageId as string,
    orderId: doc.orderId as string,
    senderType,
    senderId: doc.senderId as string,
    senderName: senderLabel(senderType),
    body: doc.body as string,
    createdAt: doc.createdAt as Date,
  };
}

export async function listMessages(
  orderId: string,
  opts: { limit?: number; before?: string } = {},
): Promise<DeliveryMessageDto[]> {
  const { limit = 50, before } = opts;
  const keys = await orderChatKeys(orderId);
  const q: { orderId: { $in: string[] }; createdAt?: { $lt: Date } } = { orderId: { $in: keys.length ? keys : [orderId] } };
  if (before) q.createdAt = { $lt: new Date(before) };

  const rows = await DeliveryMessage.find(q)
    .sort({ createdAt: -1 })
    .limit(Math.min(limit, 100))
    .lean();

  return (rows as unknown as Record<string, unknown>[]).reverse().map(toDto);
}

export async function sendMessage(params: {
  orderId: string;
  senderType: 'rider' | 'customer' | 'admin';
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
  const keys = await orderChatKeys(orderId);
  const payload = { ...dto, orderIds: keys };

  let chatOrder: { userId?: unknown; pickerId?: unknown; riderId?: unknown } | null = null;
  try {
    const lookup: Record<string, unknown>[] = [{ orderNumber: orderId }];
    if (mongoose.isValidObjectId(orderId)) lookup.push({ _id: orderId });
    chatOrder = await Order.findOne({ $or: lookup }).select('userId pickerId riderId').lean() as {
      userId?: unknown;
      pickerId?: unknown;
      riderId?: unknown;
    } | null;
  } catch {
    chatOrder = null;
  }

  const io = getIO();
  if (io) {
    for (const key of keys) {
      io.to(`order:${key}`).emit('chat:message', payload);
    }
    const { emitAdmin, orderLocationKeys } = await import('../../services/admin-realtime');
    const locations = await orderLocationKeys(orderId);
    emitAdmin(io, 'support', 'order:chat', { workforceRole: 'rider', orderId, orderIds: keys, message: payload }, locations);

    if (senderType !== 'rider') {
      const riderId = String(chatOrder?.pickerId || chatOrder?.riderId || '');
      if (riderId) {
        io.to(`rider:${riderId}`).emit('chat:message', payload);
      }
    }
  }

  // Customers connect to /customer-socket.io, not the main server used above.
  const customerId = String(chatOrder?.userId || '');
  if (customerId) {
    try {
      const { orderRealtime } = await import('../../realtime/orderRealtime');
      orderRealtime.notifyCustomer(customerId, 'chat:message', { ...payload, userId: customerId });
    } catch {
      // The message is already saved. Live delivery is best-effort.
    }
  }

  return { message: dto, duplicate: false };
}

export interface OrderChatConversationDto {
  conversationId: string;
  riderId: string;
  riderName: string;
  riderPhone: string;
  status: 'open';
  lastMessage: string;
  lastMessageAt: string | null;
  adminUnreadCount: number;
}

/** One open conversation per order a rider is currently delivering. */
export async function listOrderChats(): Promise<OrderChatConversationDto[]> {
  const orders = await Order.find({
    status: { $nin: ['delivered', 'cancelled'] },
    $or: [
      { riderStage: { $in: ['accepted', 'at_store', 'picked_up'] } },
      { status: { $in: ['on-the-way', 'arrived'] } },
    ],
  })
    .select('_id orderNumber customerName customerPhone pickerId riderId updatedAt')
    .sort({ updatedAt: -1 })
    .limit(80)
    .lean();

  const idByKey = new Map<string, string>();
  for (const order of orders) {
    const id = String(order._id);
    idByKey.set(id, id);
    if (order.orderNumber) idByKey.set(String(order.orderNumber), id);
  }
  const keys = [...idByKey.keys()];
  const recent = keys.length
    ? await DeliveryMessage.find({ orderId: { $in: keys } }).sort({ createdAt: -1 }).limit(400).lean()
    : [];
  const latest = new Map<string, { body?: string; createdAt?: Date }>();
  for (const row of recent) {
    const canon = idByKey.get(String(row.orderId));
    if (canon && !latest.has(canon)) latest.set(canon, row);
  }

  const riderIds = [...new Set(orders.map((o) => String(o.pickerId || o.riderId || '')).filter((id) => mongoose.isValidObjectId(id)))];
  const { PickerUser } = await import('../picker/picker.models');
  const riders = riderIds.length
    ? await PickerUser.find({ _id: { $in: riderIds } }).select('name').lean()
    : [];
  const riderName = new Map(riders.map((r) => [String(r._id), String((r as { name?: string }).name || 'Rider')]));

  return orders
    .map((order) => {
      const id = String(order._id);
      const last = latest.get(id);
      const who = riderName.get(String(order.pickerId || order.riderId || '')) || 'Rider';
      return {
        conversationId: id,
        riderId: String(order.pickerId || order.riderId || ''),
        riderName: String(order.customerName || 'Customer'),
        riderPhone: [order.orderNumber, who].filter(Boolean).join(' · '),
        status: 'open' as const,
        lastMessage: last?.body || '',
        lastMessageAt: last?.createdAt ? new Date(last.createdAt).toISOString() : null,
        adminUnreadCount: 0,
      };
    })
    .sort((a, b) => {
      const at = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
      const bt = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
      return bt - at;
    });
}

export async function getOrderChat(orderId: string): Promise<{
  conversation: OrderChatConversationDto;
  messages: DeliveryMessageDto[];
} | null> {
  const keys = await orderChatKeys(orderId);
  if (!keys.length) return null;
  const rows = await listOrderChats();
  const conversation = rows.find((row) => keys.includes(row.conversationId));
  const messages = await listMessages(keys[0], { limit: 100 });
  if (conversation) return { conversation, messages };

  const lookup: Record<string, unknown>[] = [{ orderNumber: orderId }];
  if (mongoose.isValidObjectId(orderId)) lookup.push({ _id: orderId });
  const order = await Order.findOne({ $or: lookup }).select('_id orderNumber customerName pickerId riderId').lean();
  if (!order) return null;
  return {
    conversation: {
      conversationId: String(order._id),
      riderId: String(order.pickerId || order.riderId || ''),
      riderName: String(order.customerName || 'Customer'),
      riderPhone: String(order.orderNumber || ''),
      status: 'open',
      lastMessage: messages.at(-1)?.body || '',
      lastMessageAt: messages.at(-1)?.createdAt ? new Date(messages.at(-1)!.createdAt).toISOString() : null,
      adminUnreadCount: 0,
    },
    messages,
  };
}
