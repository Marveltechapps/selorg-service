import mongoose from 'mongoose';
import { startOfIstDay } from '../../utils/istDate';
import { AppError } from '../../utils/AppError';
import { emitOpsUpdate } from '../../services/realtime.service';
import { WarehouseLocation } from '../warehouse/warehouse.models';
import { WarehouseInventory } from '../products/store-inventory.model';
import { Product } from '../products/products.model';
import { StockTransfer, type IStockTransfer, type IStockTransferLine, type StockTransferStatus } from './stock-transfer.model';
import type { CreateStockTransferInput, ListStockTransfersQuery, ReceiveStockTransferInput } from './stock-transfer.validation';

export type LeanTransfer = Omit<IStockTransfer, keyof mongoose.Document> & { _id: mongoose.Types.ObjectId };
type Wh = { _id: mongoose.Types.ObjectId; name: string; code: string; type?: string; status?: boolean };

function newTransferId(code: string): string {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `WTR-${code.toUpperCase().replace(/[^A-Z0-9-]/g, '')}-${ymd}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function loadWarehouse(id: string | mongoose.Types.ObjectId, label: string): Promise<Wh> {
  const wh = await WarehouseLocation.findById(id).select('_id name code type status').lean<Wh>();
  if (!wh || (wh.type && wh.type !== 'warehouse')) throw AppError.notFound(`${label} warehouse`);
  if (wh.status === false) throw AppError.badRequest(`${wh.code} is inactive`);
  return wh;
}

/** On hand - reserved - units on other approved transfers that haven't left yet. */
async function shortages(warehouseId: mongoose.Types.ObjectId, lines: IStockTransferLine[], excludeId?: mongoose.Types.ObjectId) {
  const ids = lines.map((l) => l.productId);
  const [stock, committed] = await Promise.all([
    WarehouseInventory.find({ warehouseId, productId: { $in: ids } }).select('productId quantity reservedQty').lean(),
    StockTransfer.aggregate<{ _id: mongoose.Types.ObjectId; qty: number }>([
      { $match: { fromWarehouseId: warehouseId, status: 'approved', ...(excludeId ? { _id: { $ne: excludeId } } : {}) } },
      { $unwind: '$lines' },
      { $match: { 'lines.productId': { $in: ids } } },
      { $group: { _id: '$lines.productId', qty: { $sum: '$lines.qty' } } },
    ]),
  ]);
  const onHand = new Map(stock.map((s) => [String(s.productId), s.quantity - (s.reservedQty ?? 0)]));
  const promised = new Map(committed.map((c) => [String(c._id), c.qty]));
  return lines.flatMap((l) => {
    const key = String(l.productId);
    const available = Math.max(0, (onHand.get(key) ?? 0) - (promised.get(key) ?? 0));
    return l.qty > available ? [`${l.sku || l.name} (${available} available, ${l.qty} requested)`] : [];
  });
}

export async function listTransfers(query: ListStockTransfersQuery) {
  const base: Record<string, unknown> = {};
  if (query.warehouseId) {
    const id = new mongoose.Types.ObjectId(query.warehouseId);
    base.$or = [{ fromWarehouseId: id }, { toWarehouseId: id }];
  }
  const live = query.live === 'true' || query.live === '1';
  const filter = query.status
    ? { ...base, status: query.status }
    : live
      ? { ...base, status: { $in: ['pending', 'approved', 'dispatched'] } }
      : base;
  const today = startOfIstDay();

  const [items, total, pending, urgent, approvedToday, rejectedToday, inTransit] = await Promise.all([
    StockTransfer.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean<LeanTransfer[]>(),
    StockTransfer.countDocuments(filter),
    StockTransfer.countDocuments({ ...base, status: 'pending' }),
    StockTransfer.countDocuments({ ...base, status: 'pending', priority: 'urgent' }),
    StockTransfer.countDocuments({ ...base, approvedAt: { $gte: today } }),
    StockTransfer.countDocuments({ ...base, status: 'rejected', rejectedAt: { $gte: today } }),
    StockTransfer.countDocuments({ ...base, status: 'dispatched' }),
  ]);
  return { items, total, page: query.page, limit: query.limit, kpis: { pending, urgent, approvedToday, rejectedToday, inTransit } };
}

export async function getTransfer(transferId: string): Promise<LeanTransfer> {
  const t = await StockTransfer.findOne({ transferId }).lean<LeanTransfer>();
  if (!t) throw AppError.notFound('Transfer');
  return t;
}

export async function createTransfer(input: CreateStockTransferInput, actor: string): Promise<LeanTransfer> {
  const [from, to] = await Promise.all([loadWarehouse(input.fromWarehouseId, 'Source'), loadWarehouse(input.toWarehouseId, 'Destination')]);
  const productIds = input.lines.map((l) => new mongoose.Types.ObjectId(l.productId));
  const products = await Product.find({ _id: { $in: productIds } }).select('name sku').lean();
  const byId = new Map(products.map((p) => [String(p._id), p as { name?: string; sku?: string }]));
  const missing = input.lines.find((l) => !byId.has(l.productId));
  if (missing) throw AppError.badRequest('One of the products no longer exists');

  const lines: IStockTransferLine[] = input.lines.map((l) => ({
    productId: new mongoose.Types.ObjectId(l.productId),
    sku: byId.get(l.productId)?.sku ?? '',
    name: byId.get(l.productId)?.name ?? '',
    qty: l.qty,
  }));
  const short = await shortages(from._id, lines);
  if (short.length) throw AppError.conflict(`Not enough stock at ${from.code}: ${short.join(', ')}`);

  const t = await StockTransfer.create({
    transferId: newTransferId(from.code),
    fromWarehouseId: from._id,
    fromCode: from.code,
    fromName: from.name,
    toWarehouseId: to._id,
    toCode: to.code,
    toName: to.name,
    priority: input.priority,
    reason: input.reason,
    status: 'pending',
    lines,
    requestedBy: actor,
  });
  return t.toObject() as LeanTransfer;
}

async function claim(t: LeanTransfer, from: StockTransferStatus, set: Record<string, unknown>, session?: mongoose.ClientSession) {
  const updated = await StockTransfer.findOneAndUpdate({ _id: t._id, status: from }, { $set: set }, { new: true, session }).lean<LeanTransfer>();
  if (!updated) throw AppError.conflict('This transfer was already actioned by someone else. Refresh to see its status.');
  return updated;
}

function assertStatus(t: LeanTransfer, expected: StockTransferStatus, verb: string) {
  if (t.status !== expected) throw AppError.conflict(`Cannot ${verb} a transfer that is ${t.status}`);
}

export async function approveTransfer(transferId: string, actor: string, isSuperAdmin = false) {
  const t = await getTransfer(transferId);
  assertStatus(t, 'pending', 'approve');
  if (t.requestedBy === actor && !isSuperAdmin) throw AppError.forbidden('You cannot approve a transfer you requested');
  const short = await shortages(t.fromWarehouseId, t.lines, t._id);
  if (short.length) throw AppError.conflict(`Not enough stock at ${t.fromCode}: ${short.join(', ')}`);
  return claim(t, 'pending', { status: 'approved', approvedBy: actor, approvedAt: new Date() });
}

export async function rejectTransfer(transferId: string, actor: string, reason: string) {
  const t = await getTransfer(transferId);
  assertStatus(t, 'pending', 'reject');
  return claim(t, 'pending', { status: 'rejected', rejectedBy: actor, rejectedAt: new Date(), rejectReason: reason });
}

export async function cancelTransfer(transferId: string, actor: string, reason: string) {
  const t = await getTransfer(transferId);
  if (!['pending', 'approved'].includes(t.status)) throw AppError.conflict(`Cannot cancel a transfer that is ${t.status}`);
  return claim(t, t.status, { status: 'cancelled', cancelledBy: actor, cancelReason: reason });
}

export async function dispatchTransfer(transferId: string, actor: string, vehicleNo: string) {
  const t = await getTransfer(transferId);
  assertStatus(t, 'approved', 'dispatch');
  const session = await mongoose.startSession();
  try {
    let result: LeanTransfer | null = null;
    await session.withTransaction(async () => {
      result = await claim(t, 'approved', { status: 'dispatched', dispatchedBy: actor, dispatchedAt: new Date(), vehicleNo }, session);
      for (const line of t.lines) {
        const filter = { warehouseId: t.fromWarehouseId, productId: line.productId };
        const r = await WarehouseInventory.updateOne({ ...filter, quantity: { $gte: line.qty } }, { $inc: { quantity: -line.qty } }, { session });
        if (r.modifiedCount !== 1) {
          const row = await WarehouseInventory.findOne(filter).select('quantity').session(session).lean();
          throw AppError.conflict(`Only ${row?.quantity ?? 0} units of ${line.sku || line.name} at ${t.fromCode} — can't dispatch ${line.qty}`);
        }
      }
    });
    if (!result) throw AppError.notFound('Transfer');
    emitOpsUpdate('inventory', { event: 'stock_transfer_dispatched', transferId });
    return result as LeanTransfer;
  } finally {
    await session.endSession();
  }
}

export async function receiveTransfer(transferId: string, actor: string, input: ReceiveStockTransferInput) {
  const t = await getTransfer(transferId);
  assertStatus(t, 'dispatched', 'receive');
  const received = new Map((input.lines ?? []).map((l) => [l.productId, l.receivedQty]));
  const unknown = [...received.keys()].find((id) => !t.lines.some((l) => String(l.productId) === id));
  if (unknown) throw AppError.badRequest('One of the products is not part of this transfer');
  const lines = t.lines.map((l) => ({ ...l, receivedQty: received.get(String(l.productId)) ?? l.qty }));
  const over = lines.find((l) => l.receivedQty > l.qty);
  if (over) throw AppError.badRequest(`Received quantity for ${over.sku || over.name} can't exceed the ${over.qty} dispatched`);

  const session = await mongoose.startSession();
  try {
    let result: LeanTransfer | null = null;
    await session.withTransaction(async () => {
      result = await claim(t, 'dispatched', { status: 'received', receivedBy: actor, receivedAt: new Date(), lines }, session);
      for (const line of lines) {
        if (line.receivedQty <= 0) continue;
        await WarehouseInventory.updateOne(
          { warehouseId: t.toWarehouseId, productId: line.productId },
          { $inc: { quantity: line.receivedQty }, $setOnInsert: { reservedQty: 0, isAvailable: true } },
          { upsert: true, session },
        );
      }
    });
    if (!result) throw AppError.notFound('Transfer');
    emitOpsUpdate('inventory', { event: 'stock_transfer_received', transferId });
    return result as LeanTransfer;
  } finally {
    await session.endSession();
  }
}
