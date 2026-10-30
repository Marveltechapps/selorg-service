import mongoose from 'mongoose';
import { startOfIstDay } from '../../utils/istDate';
import { AppError } from '../../utils/AppError';
import { emitOpsUpdate } from '../../services/realtime.service';
import { WarehouseLocation } from '../warehouse/warehouse.models';
import { WarehouseInventory } from '../products/store-inventory.model';
import { Product } from '../products/products.model';
import { GoodsReceipt, type IGoodsReceipt, type IGoodsReceiptLine } from './goods-receipt.model';
import type { CreateGoodsReceiptInput, ListGoodsReceiptsQuery, RecordReceiptLinesInput } from './goods-receipt.validation';

export type LeanReceipt = Omit<IGoodsReceipt, keyof mongoose.Document> & { _id: mongoose.Types.ObjectId };

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function receiptTotals(lines: IGoodsReceiptLine[]) {
  let expected = 0, received = 0, accepted = 0, rejected = 0, counted = 0;
  for (const l of lines) {
    expected += l.expectedQty;
    if (l.receivedQty !== null && l.receivedQty !== undefined) {
      counted += 1;
      received += l.receivedQty;
      accepted += l.acceptedQty ?? 0;
      rejected += l.rejectedQty ?? 0;
    }
  }
  return { lines: lines.length, counted, expected, received, accepted, rejected, shortfall: Math.max(0, expected - received) };
}

function withTotals(r: LeanReceipt) {
  return { ...r, totals: receiptTotals(r.lines) };
}

function publishReceipt(event: string, warehouseId: unknown) {
  emitOpsUpdate('warehouse', { event, warehouseId: warehouseId ? String(warehouseId) : undefined });
}

function newGrnNumber(code: string): string {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `GRN-${code.toUpperCase().replace(/[^A-Z0-9-]/g, '')}-${ymd}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

export async function listReceipts(query: ListGoodsReceiptsQuery) {
  const base: Record<string, unknown> = {};
  if (query.warehouseId) base.warehouseId = new mongoose.Types.ObjectId(query.warehouseId);
  const filter = query.status ? { ...base, status: query.status } : base;
  const today = startOfIstDay();
  const [items, total, statusCounts, completedToday] = await Promise.all([
    GoodsReceipt.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean<LeanReceipt[]>(),
    GoodsReceipt.countDocuments(filter),
    GoodsReceipt.aggregate<{ _id: string; n: number }>([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    GoodsReceipt.find({ ...base, status: 'completed', completedAt: { $gte: today } }).select('lines').lean<Pick<LeanReceipt, 'lines'>[]>(),
  ]);
  const counts = Object.fromEntries(statusCounts.map((s) => [s._id, s.n]));
  const unitsToday = completedToday.reduce((sum, r) => sum + receiptTotals(r.lines).accepted, 0);
  return {
    items: items.map(withTotals),
    total,
    page: query.page,
    limit: query.limit,
    kpis: {
      expected: counts.expected ?? 0,
      receiving: counts.receiving ?? 0,
      completedToday: completedToday.length,
      unitsReceivedToday: unitsToday,
      rejected: counts.rejected ?? 0,
    },
  };
}

export async function getReceipt(grnNumber: string): Promise<LeanReceipt> {
  const r = await GoodsReceipt.findOne({ grnNumber }).lean<LeanReceipt>();
  if (!r) throw AppError.notFound('GRN');
  return r;
}

export async function createReceipt(input: CreateGoodsReceiptInput, actor: string) {
  const warehouse = await WarehouseLocation.findById(input.warehouseId).select('code name type status').lean();
  if (!warehouse || warehouse.type !== 'warehouse') throw AppError.notFound('Warehouse');
  if (!warehouse.status) throw AppError.badRequest(`${warehouse.code} is inactive`);

  const duplicate = await GoodsReceipt.findOne({
    supplierName: new RegExp(`^${escapeRegex(input.supplierName)}$`, 'i'),
    invoiceNumber: new RegExp(`^${escapeRegex(input.invoiceNumber)}$`, 'i'),
    status: { $in: ['expected', 'receiving', 'completed'] },
  }).select('grnNumber').lean<{ grnNumber: string }>();
  if (duplicate) throw AppError.conflict(`Invoice ${input.invoiceNumber} from ${input.supplierName} is already on ${duplicate.grnNumber}`);

  const products = await Product.find({ _id: { $in: input.lines.map((l) => l.productId) } }).select('name sku').lean();
  const byId = new Map(products.map((p) => [String(p._id), p as { name?: string; sku?: string }]));
  const missing = input.lines.find((l) => !byId.has(l.productId));
  if (missing) throw AppError.badRequest('One of the products no longer exists');

  try {
    const receipt = await GoodsReceipt.create({
      grnNumber: newGrnNumber(warehouse.code),
      warehouseId: warehouse._id,
      warehouseCode: warehouse.code,
      warehouseName: warehouse.name,
      supplierName: input.supplierName,
      invoiceNumber: input.invoiceNumber,
      poNumber: input.poNumber || undefined,
      expectedDate: input.expectedDate,
      notes: input.notes || undefined,
      status: 'expected',
      createdBy: actor,
      lines: input.lines.map((l) => ({
        productId: new mongoose.Types.ObjectId(l.productId),
        sku: byId.get(l.productId)?.sku ?? '',
        name: byId.get(l.productId)?.name ?? '',
        expectedQty: l.expectedQty,
        unitCost: l.unitCost,
        receivedQty: null,
        acceptedQty: null,
        rejectedQty: null,
      })),
    });
    const saved = withTotals(receipt.toObject() as LeanReceipt);
    publishReceipt('goods_receipt_created', warehouse._id);
    return saved;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw AppError.conflict(`Invoice ${input.invoiceNumber} from ${input.supplierName} is already received`);
    throw err;
  }
}

/** Atomically moves a receipt between statuses; `from` guards against double clicks and races. */
async function transition(grnNumber: string, from: IGoodsReceipt['status'][], set: Record<string, unknown>) {
  const updated = await GoodsReceipt.findOneAndUpdate({ grnNumber, status: { $in: from } }, { $set: set }, { new: true }).lean<LeanReceipt>();
  if (!updated) {
    const current = await getReceipt(grnNumber);
    throw AppError.conflict(`${grnNumber} is ${current.status} and can't do that now`);
  }
  return withTotals(updated);
}

export async function startReceiving(grnNumber: string, actor: string) {
  const updated = await transition(grnNumber, ['expected'], { status: 'receiving', receivingStartedBy: actor, receivingStartedAt: new Date() });
  publishReceipt('goods_receipt_started', updated.warehouseId);
  return updated;
}

export async function recordLines(grnNumber: string, input: RecordReceiptLinesInput) {
  const receipt = await getReceipt(grnNumber);
  if (receipt.status !== 'receiving') throw AppError.conflict(`Start receiving ${grnNumber} before recording counts`);
  const updates = new Map(input.lines.map((l) => [l.productId, l]));
  const unknown = [...updates.keys()].find((id) => !receipt.lines.some((l) => String(l.productId) === id));
  if (unknown) throw AppError.badRequest('One of the products is not on this GRN');

  const lines = receipt.lines.map((line) => {
    const u = updates.get(String(line.productId));
    if (!u) return line;
    return {
      ...line,
      receivedQty: u.receivedQty,
      rejectedQty: u.rejectedQty,
      acceptedQty: u.receivedQty - u.rejectedQty,
      batchNo: u.batchNo || line.batchNo,
      expiryDate: u.expiryDate ?? line.expiryDate,
    };
  });
  const updated = await GoodsReceipt.findOneAndUpdate({ _id: receipt._id, status: 'receiving' }, { $set: { lines } }, { new: true, runValidators: true }).lean<LeanReceipt>();
  if (!updated) throw AppError.conflict(`${grnNumber} was completed or rejected while you were counting`);
  const saved = withTotals(updated);
  publishReceipt('goods_receipt_counted', saved.warehouseId);
  return saved;
}

export async function completeReceipt(grnNumber: string, actor: string) {
  const receipt = await getReceipt(grnNumber);
  if (receipt.status !== 'receiving') throw AppError.conflict(`${grnNumber} is ${receipt.status} and can't be accepted`);
  const uncounted = receipt.lines.filter((l) => l.receivedQty === null || l.receivedQty === undefined).length;
  if (uncounted) throw AppError.badRequest(`${uncounted} line${uncounted === 1 ? ' is' : 's are'} not counted yet. Enter received quantities (0 if nothing arrived).`);
  if (receiptTotals(receipt.lines).accepted === 0) throw AppError.badRequest('Nothing was accepted. Reject the GRN instead.');

  const session = await mongoose.startSession();
  try {
    let result: LeanReceipt | null = null;
    await session.withTransaction(async () => {
      const claimed = await GoodsReceipt.updateOne(
        { _id: receipt._id, status: 'receiving' },
        { $set: { status: 'completed', completedBy: actor, completedAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) throw AppError.conflict(`${grnNumber} was already completed`);
      for (const line of receipt.lines) {
        const qty = line.acceptedQty ?? 0;
        if (qty <= 0) continue;
        await WarehouseInventory.updateOne(
          { warehouseId: receipt.warehouseId, productId: line.productId },
          { $inc: { quantity: qty }, $setOnInsert: { reservedQty: 0, isAvailable: true, lowStockThreshold: 5 } },
          { upsert: true, session },
        );
      }
      result = await GoodsReceipt.findById(receipt._id).session(session).lean<LeanReceipt>();
    });
    if (!result) throw AppError.notFound('GRN');
    emitOpsUpdate('inventory', { event: 'goods_receipt_completed', warehouseId: String(receipt.warehouseId) });
    publishReceipt('goods_receipt_completed', receipt.warehouseId);
    return withTotals(result);
  } finally {
    await session.endSession();
  }
}

export async function rejectReceipt(grnNumber: string, actor: string, reason: string) {
  const updated = await transition(grnNumber, ['expected', 'receiving'], { status: 'rejected', rejectedBy: actor, rejectReason: reason });
  publishReceipt('goods_receipt_rejected', updated.warehouseId);
  return updated;
}
