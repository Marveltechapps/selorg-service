import { createHash, randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { invalidateCatalogCaches } from '../../utils/cache';
import { recordAuditLog } from '../../services/audit.service';
import { emitOpsUpdate } from '../../services/realtime.service';
import { clearSellableStockCache } from '../products/products.stock';
import { DarkStore } from '../store/dark-store.model';
import { Product } from '../products/products.model';
import { StoreInventory, WarehouseInventory } from '../products/store-inventory.model';
import {
  BulkStockJob,
  BulkStockLock,
  StoreStockAdjustment,
  type IBulkStockJob,
} from './bulk-stock-load.model';
import { BULK_STOCK_MAX_QTY, type BulkStockLoadInput, type BulkStockPreviewInput } from './bulk-stock-load.validation';

const LOCK_ID = 'global';
const LOCK_TTL_MS = 15 * 60 * 1000;
const MAX_PAIRS = 250_000;
const OPS_PER_BATCH = 1_000;
const FAILURE_CAP = 100;
const SYNC_PAIRS = 800;

export interface BulkStockActor {
  adminId?: string;
  /** null means a network-wide admin. Otherwise store ids, codes, and names they may write. */
  storeCandidates: string[] | null;
  ipAddress?: string;
  userAgent?: string;
}

export interface ResolvedStore {
  id: string;
  name: string;
  code: string;
  isActive: boolean;
}

export interface StockDecision {
  ok: boolean;
  previous: number;
  updated: number;
  reserved: number;
  reason?: string;
}

export interface BulkStockPreview {
  mode: 'add' | 'set';
  quantity: number;
  productCount: number;
  storeCount: number;
  pairCount: number;
  previousStockTotal: number;
  newStockTotal: number;
  totalQuantity: number;
  appliedPairs: number;
  skippedPairs: number;
  skipped: { reserved: number; overflow: number };
  stores: ResolvedStore[];
  sample: Array<{
    productId: string;
    productName: string;
    sku: string;
    storeId: string;
    storeName: string;
    previous: number;
    next: number;
    reserved: number;
    skippedReason?: string;
  }>;
}

type Scope = {
  stores: ResolvedStore[];
  productIds: mongoose.Types.ObjectId[];
  pairCount: number;
};

/**
 * On-hand change for one product at one store.
 * Add increases quantity and never touches reserved stock.
 * Set replaces on-hand only when the result still covers units held by open orders.
 */
export function decideStockChange(
  mode: 'add' | 'set',
  previous: number,
  reserved: number,
  quantity: number,
): StockDecision {
  const prev = Math.max(0, Math.floor(Number(previous) || 0));
  const held = Math.max(0, Math.floor(Number(reserved) || 0));
  const qty = Math.floor(Number(quantity) || 0);
  if (qty < 1) return { ok: false, previous: prev, updated: prev, reserved: held, reason: 'Quantity must be at least 1' };
  if (mode === 'add') {
    const updated = prev + qty;
    if (updated > BULK_STOCK_MAX_QTY) {
      return { ok: false, previous: prev, updated: prev, reserved: held, reason: `Stock would exceed ${BULK_STOCK_MAX_QTY}` };
    }
    return { ok: true, previous: prev, updated, reserved: held };
  }
  if (held > qty) {
    return {
      ok: false,
      previous: prev,
      updated: prev,
      reserved: held,
      reason: `Open orders already hold ${held} unit(s), which is more than ${qty}`,
    };
  }
  return { ok: true, previous: prev, updated: qty, reserved: held };
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
}

function storeAllowed(store: { _id: unknown; code?: string; name?: string }, candidates: string[] | null): boolean {
  if (candidates === null) return true;
  const allowed = new Set(candidates.map((value) => value.trim().toLowerCase()).filter(Boolean));
  const keys = [String(store._id), store.code, store.name].map((value) => String(value || '').trim().toLowerCase());
  return keys.some((key) => key && allowed.has(key));
}

function requestHash(input: BulkStockLoadInput | BulkStockPreviewInput): string {
  const body = {
    mode: input.mode,
    quantity: input.quantity,
    allStores: input.allStores,
    storeIds: uniqueIds(input.storeIds).sort(),
    allProducts: input.allProducts,
    productIds: uniqueIds(input.productIds).sort(),
    allCategories: input.allCategories,
    categoryIds: uniqueIds(input.categoryIds).sort(),
    status: input.status,
    q: input.q,
    warehouseId: input.warehouseId || '',
    saleableOnly: input.saleableOnly,
  };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

async function resolveScope(input: BulkStockPreviewInput, actor: BulkStockActor): Promise<Scope> {
  const storeFilter: Record<string, unknown> = input.allStores
    ? { isActive: true }
    : { _id: { $in: uniqueIds(input.storeIds) } };
  let stores = await DarkStore.find(storeFilter).select('name code isActive').lean();
  if (!input.allStores) {
    const found = new Set(stores.map((store) => String(store._id)));
    const missing = uniqueIds(input.storeIds).filter((id) => !found.has(id));
    if (missing.length) throw AppError.badRequest('One or more dark stores were not found.');
    const denied = stores.filter((store) => !storeAllowed(store, actor.storeCandidates));
    if (denied.length) throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
  } else if (actor.storeCandidates !== null) {
    stores = stores.filter((store) => storeAllowed(store, actor.storeCandidates));
  }
  if (!stores.length) {
    throw AppError.badRequest(input.allStores ? 'No active dark stores are available for this account.' : 'Select at least one dark store.');
  }

  const and: Record<string, unknown>[] = [{ $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] }];
  if (input.status !== 'all') and.push({ status: input.status });
  if (input.saleableOnly) {
    and.push({ isActive: { $ne: false }, isSaleable: { $ne: false }, status: 'active' });
  }
  if (!input.allCategories) {
    const categoryIds = uniqueIds(input.categoryIds).map((id) => new mongoose.Types.ObjectId(id));
    and.push({ $or: [{ categoryId: { $in: categoryIds } }, { subcategoryId: { $in: categoryIds } }] });
  }
  if (!input.allProducts) {
    and.push({ _id: { $in: uniqueIds(input.productIds).map((id) => new mongoose.Types.ObjectId(id)) } });
  }
  const search = String(input.q || '').trim();
  if (search) {
    const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    and.push({ $or: [{ name: regex }, { sku: regex }, { brand: regex }] });
  }
  if (input.warehouseId) {
    const warehouseProductIds = await WarehouseInventory.distinct('productId', { warehouseId: input.warehouseId });
    and.push({ _id: { $in: warehouseProductIds } });
  }

  const products = await Product.find({ $and: and }).select('_id').lean();
  if (!products.length) throw AppError.badRequest('No products match these filters.');
  const pairCount = products.length * stores.length;
  if (pairCount > MAX_PAIRS) {
    throw AppError.badRequest(
      `This selection is ${pairCount.toLocaleString()} product-store rows. Narrow the stores, categories, or products below ${MAX_PAIRS.toLocaleString()} rows.`,
    );
  }

  return {
    stores: stores.map((store) => ({
      id: String(store._id),
      name: store.name || store.code || 'Store',
      code: store.code || '',
      isActive: store.isActive !== false,
    })),
    productIds: products.map((product) => product._id as mongoose.Types.ObjectId),
    pairCount,
  };
}

async function inventoryTotals(scope: Scope, quantity: number, mode: 'add' | 'set') {
  const storeIds = scope.stores.map((store) => new mongoose.Types.ObjectId(store.id));
  const [row] = await StoreInventory.aggregate<{
    previous: number;
    blockedReserved: number;
    blockedReservedQty: number;
    overflow: number;
  }>([
    { $match: { storeId: { $in: storeIds }, productId: { $in: scope.productIds } } },
    {
      $group: {
        _id: null,
        previous: { $sum: { $ifNull: ['$quantity', 0] } },
        blockedReserved: { $sum: { $cond: [{ $gt: [{ $ifNull: ['$reservedQty', 0] }, quantity] }, 1, 0] } },
        blockedReservedQty: {
          $sum: { $cond: [{ $gt: [{ $ifNull: ['$reservedQty', 0] }, quantity] }, { $ifNull: ['$quantity', 0] }, 0] },
        },
        overflow: {
          $sum: {
            $cond: [{ $gt: [{ $add: [{ $ifNull: ['$quantity', 0] }, quantity] }, BULK_STOCK_MAX_QTY] }, 1, 0],
          },
        },
      },
    },
  ]);
  const previous = row?.previous || 0;
  const skippedReserved = mode === 'set' ? row?.blockedReserved || 0 : 0;
  const skippedOverflow = mode === 'add' ? row?.overflow || 0 : 0;
  const appliedPairs = scope.pairCount - skippedReserved - skippedOverflow;
  const newStockTotal =
    mode === 'add'
      ? previous + appliedPairs * quantity
      : (row?.blockedReservedQty || 0) + appliedPairs * quantity;
  return {
    previousStockTotal: previous,
    newStockTotal,
    appliedPairs,
    skippedPairs: skippedReserved + skippedOverflow,
    skipped: { reserved: skippedReserved, overflow: skippedOverflow },
  };
}

export async function previewBulkStockLoad(input: BulkStockPreviewInput, actor: BulkStockActor): Promise<BulkStockPreview> {
  const scope = await resolveScope(input, actor);
  const totals = await inventoryTotals(scope, input.quantity, input.mode);
  const sampleProducts = scope.productIds.slice(0, 4);
  const sampleStores = scope.stores.slice(0, 2);
  const [productDocs, existing] = await Promise.all([
    Product.find({ _id: { $in: sampleProducts } }).select('name sku').lean(),
    StoreInventory.find({
      productId: { $in: sampleProducts },
      storeId: { $in: sampleStores.map((store) => new mongoose.Types.ObjectId(store.id)) },
    })
      .select('productId storeId quantity reservedQty')
      .lean(),
  ]);
  const names = new Map(productDocs.map((product) => [String(product._id), product]));
  const onHand = new Map(existing.map((row) => [`${row.storeId}:${row.productId}`, row]));
  const sample: BulkStockPreview['sample'] = [];
  for (const productId of sampleProducts) {
    for (const store of sampleStores) {
      const row = onHand.get(`${store.id}:${productId}`);
      const decision = decideStockChange(input.mode, Number(row?.quantity) || 0, Number(row?.reservedQty) || 0, input.quantity);
      const product = names.get(String(productId));
      sample.push({
        productId: String(productId),
        productName: product?.name || 'Product',
        sku: product?.sku || '',
        storeId: store.id,
        storeName: store.name,
        previous: decision.previous,
        next: decision.ok ? decision.updated : decision.previous,
        reserved: decision.reserved,
        skippedReason: decision.ok ? undefined : decision.reason,
      });
      if (sample.length >= 8) break;
    }
    if (sample.length >= 8) break;
  }
  return {
    mode: input.mode,
    quantity: input.quantity,
    productCount: scope.productIds.length,
    storeCount: scope.stores.length,
    pairCount: scope.pairCount,
    totalQuantity: totals.appliedPairs * input.quantity,
    ...totals,
    stores: scope.stores,
    sample,
  };
}

function presentJob(job: IBulkStockJob & { _id?: unknown }): Record<string, unknown> {
  const processed = job.processed || 0;
  const total = job.pairCount || 0;
  return {
    jobId: String(job._id || ''),
    status: job.status,
    mode: job.mode,
    quantity: job.quantity,
    productCount: job.productCount,
    storeCount: job.storeCount,
    pairCount: total,
    processed,
    succeeded: job.succeeded,
    failed: job.failed,
    percent: total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : job.status === 'completed' ? 100 : 0,
    previousStockTotal: job.previousStockTotal,
    newStockTotal: job.newStockTotal,
    failures: job.failures || [],
    error: job.error || '',
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
  };
}

async function acquireLock(owner: string): Promise<boolean> {
  const expiresAt = new Date(Date.now() + LOCK_TTL_MS);
  try {
    const doc = await BulkStockLock.findOneAndUpdate(
      { _id: LOCK_ID, expiresAt: { $lte: new Date() } },
      { $set: { owner, expiresAt } },
      { upsert: true, new: true },
    ).lean();
    return doc?.owner === owner;
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 11000) return false;
    throw err;
  }
}

async function touchLock(owner: string): Promise<boolean> {
  const updated = await BulkStockLock.updateOne(
    { _id: LOCK_ID, owner },
    { $set: { expiresAt: new Date(Date.now() + LOCK_TTL_MS) } },
  );
  return updated.matchedCount > 0;
}

async function releaseLock(owner: string): Promise<void> {
  await BulkStockLock.updateOne({ _id: LOCK_ID, owner }, { $set: { owner: '', expiresAt: new Date(0) } });
}

function inventoryOp(storeId: mongoose.Types.ObjectId, productId: mongoose.Types.ObjectId, mode: 'add' | 'set', quantity: number) {
  const quantityExpr =
    mode === 'add'
      ? { $add: [{ $ifNull: ['$quantity', 0] }, quantity] }
      : {
          $cond: [{ $lte: [{ $ifNull: ['$reservedQty', 0] }, quantity] }, quantity, { $ifNull: ['$quantity', 0] }],
        };
  const sellableExpr =
    mode === 'add'
      ? { $gt: [{ $add: [{ $ifNull: ['$quantity', 0] }, quantity] }, { $ifNull: ['$reservedQty', 0] }] }
      : {
          $and: [
            { $lte: [{ $ifNull: ['$reservedQty', 0] }, quantity] },
            { $gt: [quantity, { $ifNull: ['$reservedQty', 0] }] },
          ],
        };
  return {
    updateOne: {
      filter: { storeId, productId },
      update: [
        {
          $set: {
            storeId,
            productId,
            quantity: quantityExpr,
            reservedQty: { $ifNull: ['$reservedQty', 0] },
            isAvailable: { $cond: [sellableExpr, true, { $ifNull: ['$isAvailable', true] }] },
            lowStockThreshold: { $ifNull: ['$lowStockThreshold', 5] },
            createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
            updatedAt: '$$NOW',
          },
        },
      ],
      upsert: true,
    },
  };
}

async function runJob(jobId: mongoose.Types.ObjectId, input: BulkStockLoadInput, actor: BulkStockActor, owner: string): Promise<void> {
  const job = await BulkStockJob.findById(jobId);
  if (!job || job.status !== 'running') return;
  const scope = await resolveScope(input, actor);
  const totals = await inventoryTotals(scope, input.quantity, input.mode);
  job.productCount = scope.productIds.length;
  job.storeCount = scope.stores.length;
  job.pairCount = scope.pairCount;
  job.previousStockTotal = totals.previousStockTotal;
  job.newStockTotal = totals.newStockTotal;
  await job.save();

  const storeIds = scope.stores.map((store) => new mongoose.Types.ObjectId(store.id));
  const batchProducts = Math.max(1, Math.floor(OPS_PER_BATCH / storeIds.length));
  const failures = [...(job.failures || [])];
  let succeeded = 0;
  let failed = 0;
  let processed = 0;

  try {
    for (let offset = 0; offset < scope.productIds.length; offset += batchProducts) {
      if (!(await touchLock(owner))) {
        throw new Error('Bulk stock lock was lost before this batch finished.');
      }
      const slice = scope.productIds.slice(offset, offset + batchProducts);
      const existing = await StoreInventory.find({ storeId: { $in: storeIds }, productId: { $in: slice } })
        .select('storeId productId quantity reservedQty')
        .lean();
      const current = new Map(existing.map((row) => [`${row.storeId}:${row.productId}`, row]));
      const ops: ReturnType<typeof inventoryOp>[] = [];
      const history: Array<Record<string, unknown>> = [];
      for (const productId of slice) {
        for (const storeId of storeIds) {
          processed += 1;
          const row = current.get(`${storeId}:${productId}`);
          const decision = decideStockChange(input.mode, Number(row?.quantity) || 0, Number(row?.reservedQty) || 0, input.quantity);
          if (!decision.ok) {
            failed += 1;
            if (failures.length < FAILURE_CAP) {
              failures.push({ storeId: String(storeId), productId: String(productId), reason: decision.reason || 'Skipped' });
            }
            continue;
          }
          ops.push(inventoryOp(storeId, productId, input.mode, input.quantity));
          history.push({
            jobId,
            adminId: actor.adminId || '',
            storeId,
            productId,
            mode: input.mode,
            quantityApplied: input.quantity,
            previousQuantity: decision.previous,
            updatedQuantity: decision.updated,
            reservedQty: decision.reserved,
          });
        }
      }
      if (ops.length) {
        await StoreInventory.bulkWrite(ops as never[], { ordered: false });
        succeeded += ops.length;
        await StoreStockAdjustment.insertMany(history, { ordered: false });
      }
      await BulkStockJob.updateOne({ _id: jobId }, { $set: { processed, succeeded, failed, failures } });
    }

    clearSellableStockCache();
    try {
      await invalidateCatalogCaches();
    } catch (err) {
      logger.warn('[bulk-stock] catalog cache clear failed', { error: (err as Error).message, jobId: String(jobId) });
    }
    await BulkStockJob.updateOne(
      { _id: jobId },
      { $set: { status: 'completed', processed, succeeded, failed, failures, finishedAt: new Date() } },
    );
    emitOpsUpdate('inventory', { event: 'bulk_stock_load', jobId: String(jobId), succeeded, failed });
    emitOpsUpdate('darkstore', { event: 'bulk_stock_load', jobId: String(jobId) });
    await recordAuditLog({
      module: 'store-inv',
      action: 'bulk_stock_load',
      entityType: 'BulkStockJob',
      entityId: String(jobId),
      userId: actor.adminId,
      severity: failed > 0 ? 'warning' : 'info',
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
      details: {
        mode: input.mode,
        quantity: input.quantity,
        productCount: scope.productIds.length,
        storeCount: scope.stores.length,
        succeeded,
        failed,
        previousStockTotal: totals.previousStockTotal,
        newStockTotal: totals.newStockTotal,
      },
    });
  } catch (err) {
    const message = (err as Error).message || 'Bulk stock load failed';
    logger.error('[bulk-stock] job failed', { jobId: String(jobId), error: message });
    await BulkStockJob.updateOne(
      { _id: jobId },
      { $set: { status: 'failed', processed, succeeded, failed, failures, error: message, finishedAt: new Date() } },
    );
    await recordAuditLog({
      module: 'store-inv',
      action: 'bulk_stock_load_failed',
      entityType: 'BulkStockJob',
      entityId: String(jobId),
      userId: actor.adminId,
      severity: 'error',
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
      details: { error: message, succeeded, failed },
    });
  } finally {
    await releaseLock(owner);
  }
}

export async function applyBulkStockLoad(
  input: BulkStockLoadInput,
  actor: BulkStockActor,
  options?: { wait?: boolean },
): Promise<Record<string, unknown>> {
  const hash = requestHash(input);
  const existing = await BulkStockJob.findOne({ idempotencyKey: input.idempotencyKey }).lean();
  if (existing) {
    if (existing.requestHash !== hash) {
      throw new AppError('This submission key was already used for a different stock load.', 409, 'IDEMPOTENCY_CONFLICT');
    }
    return presentJob(existing);
  }

  const scope = await resolveScope(input, actor);
  const owner = randomUUID();
  const locked = await acquireLock(owner);
  if (!locked) {
    const running = await BulkStockJob.findOne({ status: 'running' }).sort({ createdAt: -1 }).select('_id').lean();
    throw new AppError('Another bulk stock load is already running.', 409, 'BULK_STOCK_IN_PROGRESS', {
      jobId: running?._id ? String(running._id) : undefined,
    });
  }

  try {
    const again = await BulkStockJob.findOne({ idempotencyKey: input.idempotencyKey }).lean();
    if (again) {
      await releaseLock(owner);
      if (again.requestHash !== hash) {
        throw new AppError('This submission key was already used for a different stock load.', 409, 'IDEMPOTENCY_CONFLICT');
      }
      return presentJob(again);
    }
    const created = await BulkStockJob.create({
      idempotencyKey: input.idempotencyKey,
      requestHash: hash,
      adminId: actor.adminId || '',
      mode: input.mode,
      quantity: input.quantity,
      status: 'running',
      productCount: scope.productIds.length,
      storeCount: scope.stores.length,
      pairCount: scope.pairCount,
      startedAt: new Date(),
    });
    const wait = options?.wait === true || scope.pairCount <= SYNC_PAIRS;
    if (wait) {
      await runJob(created._id as mongoose.Types.ObjectId, input, actor, owner);
      const done = await BulkStockJob.findById(created._id).lean();
      return presentJob(done || created.toObject());
    }
    void runJob(created._id as mongoose.Types.ObjectId, input, actor, owner);
    return presentJob(created.toObject());
  } catch (err) {
    await releaseLock(owner);
    const code = (err as { code?: number }).code;
    if (code === 11000) {
      const raced = await BulkStockJob.findOne({ idempotencyKey: input.idempotencyKey }).lean();
      if (raced) return presentJob(raced);
    }
    throw err;
  }
}

export async function getBulkStockJob(jobId: string, actor: BulkStockActor): Promise<Record<string, unknown>> {
  if (!mongoose.Types.ObjectId.isValid(jobId)) throw AppError.badRequest('Invalid job id');
  const job = await BulkStockJob.findById(jobId).lean();
  if (!job) throw AppError.notFound('Bulk stock load');
  if (actor.storeCandidates !== null && job.adminId && actor.adminId && job.adminId !== actor.adminId) {
    throw AppError.forbidden('You do not have access to this stock load.', 'SCOPE_VIOLATION');
  }
  return presentJob(job);
}
