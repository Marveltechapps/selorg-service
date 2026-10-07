import mongoose from 'mongoose';
import { Order, IOrder } from './order.model';

// ObjectId.isValid() accepts any 12-char string, so order numbers like "ADM-MUWJ5XDQ" would be read as _id.
const OBJECT_ID_HEX = /^[a-f\d]{24}$/i;

export function orderFilter(orderId: string): { _id: string } | { orderNumber: string } {
  return OBJECT_ID_HEX.test(orderId) ? { _id: orderId } : { orderNumber: orderId };
}

export function findById(orderId: string) {
  return Order.findOne(orderFilter(orderId));
}

export function findByIdLean(orderId: string) {
  return Order.findOne(orderFilter(orderId)).lean();
}

export function findOneForUser(orderId: string, userId: string | mongoose.Types.ObjectId) {
  return Order.findOne({ ...orderFilter(orderId), userId });
}

export function findOneForUserLean(orderId: string, userId: string | mongoose.Types.ObjectId) {
  return Order.findOne({ ...orderFilter(orderId), userId }).lean();
}

export function listForUser(userId: mongoose.Types.ObjectId, query: Record<string, unknown>, skip: number, limit: number) {
  return Order.find({ userId, ...query })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .lean();
}

export function countForUser(userId: mongoose.Types.ObjectId, query: Record<string, unknown>) {
  return Order.countDocuments({ userId, ...query });
}

export function countAll() {
  return Order.countDocuments();
}

interface OrderCounterDoc {
  _id: string;
  seq: number;
}

function orderCounterModel(): mongoose.Model<OrderCounterDoc> {
  const name = 'OrderNumberCounter';
  const existing = mongoose.models[name] as mongoose.Model<OrderCounterDoc> | undefined;
  if (existing) return existing;
  const schema = new mongoose.Schema<OrderCounterDoc>(
    { _id: { type: String }, seq: { type: Number, default: 0 } },
    { collection: 'order_number_counters', versionKey: false },
  );
  return mongoose.model<OrderCounterDoc>(name, schema);
}

const seededOrderCounters = new Set<string>();

async function seedOrderCounter(key: string): Promise<void> {
  if (seededOrderCounters.has(key)) return;
  const latest = await Order.findOne({ orderNumber: new RegExp(`^${key}-\\d+$`) })
    .sort({ orderNumber: -1 })
    .select('orderNumber')
    .lean();
  const max = Number(String(latest?.orderNumber || '').slice(key.length + 1)) || 0;
  await orderCounterModel().updateOne({ _id: key }, { $max: { seq: max } }, { upsert: true });
  seededOrderCounters.add(key);
}

export async function generateOrderNumber(): Promise<string> {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = `ORD-${date}`;
  await seedOrderCounter(key);
  const doc = await orderCounterModel().findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return `${key}-${String(Number(doc?.seq || 1)).padStart(5, '0')}`;
}

export function create(payload: Record<string, unknown>[], session: mongoose.ClientSession) {
  return Order.create(payload as Partial<IOrder>[], { session });
}
