import { Router, type Request, type Response, type NextFunction } from 'express';
import mongoose from 'mongoose';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { emitOpsUpdate } from '../../services/realtime.service';
import { importSkuMasterForDarkStore, importSkuMasterForWarehouse, uploadMiddleware } from '../mastersheet/mastersheet.controller';
import { validate } from '../../middleware/validate.middleware';
import { assertDarkStoreAccess, assertWarehouseAccess, darkStoreCandidates, warehouseCandidates } from './staff-scope';
import {
  addStoreInventorySchema,
  inventoryIdParamsSchema,
  updateStoreInventorySchema,
  addWarehouseInventorySchema,
  updateWarehouseInventorySchema,
  type AddStoreInventoryInput,
  type UpdateStoreInventoryInput,
  type AddWarehouseInventoryInput,
  type UpdateWarehouseInventoryInput,
} from './store-inventory.validation';
import { bulkStockJobParamsSchema, bulkStockLoadSchema, bulkStockPreviewSchema, type BulkStockLoadInput, type BulkStockPreviewInput } from './bulk-stock-load.validation';
import { applyBulkStockLoad, getBulkStockJob, previewBulkStockLoad, type BulkStockActor } from './bulk-stock-load.service';

const router = Router();
const isObjectId = (v: string) => /^[a-f0-9]{24}$/i.test(v);

// ── Warehouse Inventory ───────────────────────────────────────────────────────

router.get('/warehouse-inventory', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { WarehouseInventory } = await import('../products/store-inventory.model');
    const { Product } = await import('../products/products.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(1000, parseInt(req.query.limit as string, 10) || 50);
    const { warehouseId } = req.query as Record<string, string>;
    let query: Record<string, unknown> = {};
    // Location scope: a scoped caller only ever reads its own (or supplying) warehouses.
    const allowed = await warehouseCandidates(req);
    const allowedIds = allowed === null ? null : allowed.filter(isObjectId);
    if (warehouseId) {
      if (!isObjectId(warehouseId)) throw AppError.badRequest('Invalid warehouseId');
      if (allowedIds !== null && !allowedIds.includes(warehouseId)) {
        throw AppError.forbidden('You do not have access to this warehouse.', 'SCOPE_VIOLATION');
      }
      query.warehouseId = warehouseId;
    } else if (allowedIds !== null) {
      query.warehouseId = { $in: allowedIds };
    }
    const liveOnly = req.query.live === '1' || req.query.live === 'true';
    if (liveOnly) {
      query = {
        $and: [
          query,
          {
            $or: [
              { quantity: { $gt: 0 } },
              { reservedQty: { $gt: 0 } },
              { $expr: { $gt: ['$updatedAt', { $add: ['$createdAt', 1000] }] } },
            ],
          },
        ],
      };
    }
    const [items, total, liveStats] = await Promise.all([
      WarehouseInventory.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      WarehouseInventory.countDocuments(query),
      liveOnly
        ? WarehouseInventory.aggregate<{ skus: number; reserved: number; outOfStock: number; lowStock: number; availableSkus: number }>([
            { $match: query },
            {
              $group: {
                _id: null,
                skus: { $sum: 1 },
                reserved: { $sum: '$reservedQty' },
                outOfStock: {
                  $sum: { $cond: [{ $lte: [{ $subtract: ['$quantity', '$reservedQty'] }, 0] }, 1, 0] },
                },
                lowStock: {
                  $sum: {
                    $cond: [{
                      $and: [
                        { $gt: [{ $subtract: ['$quantity', '$reservedQty'] }, 0] },
                        { $lte: [{ $subtract: ['$quantity', '$reservedQty'] }, '$lowStockThreshold'] },
                      ],
                    }, 1, 0],
                  },
                },
                availableSkus: {
                  $sum: {
                    $cond: [{
                      $and: [
                        { $eq: ['$isAvailable', true] },
                        { $gt: [{ $subtract: ['$quantity', '$reservedQty'] }, 0] },
                      ],
                    }, 1, 0],
                  },
                },
              },
            },
          ])
        : Promise.resolve([]),
    ]);
    const productIds = [...new Set(items.map((i) => String(i.productId)))];
    const whIds = [...new Set(items.map((i) => String(i.warehouseId)))];
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const [products, warehouses] = await Promise.all([
      Product.find({ _id: { $in: productIds } }).select('name sku price mrp imageUrl thumbnailUrl status').lean(),
      WarehouseLocation.find({ _id: { $in: whIds } }).select('name code').lean(),
    ]);
    const productMap = Object.fromEntries(products.map((p) => [String(p._id), p]));
    const warehouseMap = Object.fromEntries(warehouses.map((w) => [String(w._id), w]));
    const enriched = items.map((i) => ({
      ...i,
      product: productMap[String(i.productId)] ?? null,
      warehouse: warehouseMap[String(i.warehouseId)] ?? null,
    }));
    const stats = liveStats[0];
    res.json(ResponseFormatter.success({
      items: enriched,
      total,
      page,
      limit,
      ...(stats ? {
        live: {
          skus: stats.skus,
          available: stats.availableSkus,
          reserved: stats.reserved,
          outOfStock: stats.outOfStock,
          lowStock: stats.lowStock,
        },
      } : {}),
    }));
  } catch (err) { next(err); }
});

async function auditWarehouseStock(req: Request, action: string, entityId: string, details: Record<string, unknown>, severity?: 'warning') {
  const { recordAuditLog } = await import('../../services/audit.service');
  await recordAuditLog({
    module: 'wh-products',
    action,
    entityType: 'WarehouseInventory',
    entityId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details,
  });
}

const OPEN_WD_STATUSES = ['pending', 'accepted', 'packed'];

router.post('/warehouse-inventory', validate(addWarehouseInventorySchema), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { WarehouseInventory } = await import('../products/store-inventory.model');
    const { Product } = await import('../products/products.model');
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const input = req.body as AddWarehouseInventoryInput;
    await assertWarehouseAccess(req, 'write', String(input.warehouseId));
    const [warehouse, product] = await Promise.all([
      WarehouseLocation.findById(input.warehouseId).select('code type').lean(),
      Product.findById(input.productId).select('sku name').lean<{ sku?: string; name?: string }>(),
    ]);
    if (!warehouse || warehouse.type !== 'warehouse') throw AppError.notFound('Warehouse');
    if (!product) throw AppError.notFound('Product');
    if (await WarehouseInventory.exists({ warehouseId: input.warehouseId, productId: input.productId })) {
      throw AppError.conflict(`${product.name ?? 'This product'} is already stocked at ${warehouse.code}`);
    }
    const item = await WarehouseInventory.create({ ...input, reservedQty: 0 });
    await auditWarehouseStock(req, 'stock_add', String(item._id), {
      warehouse: warehouse.code, sku: product.sku, quantity: item.quantity, lowStockThreshold: item.lowStockThreshold,
    });
    emitOpsUpdate('inventory', { event: 'warehouse_stock_add', warehouseId: String(input.warehouseId) });
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err) {
    if ((err as { code?: number }).code === 11000) { next(AppError.conflict('This product is already stocked at this warehouse')); return; }
    next(err);
  }
});

router.post('/warehouse-inventory/mastersheet', uploadMiddleware, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const warehouseId = String(req.body?.warehouseId || req.query.warehouseId || '').trim();
    if (!isObjectId(warehouseId)) throw AppError.badRequest('Select a warehouse before uploading the master sheet.');
    await assertWarehouseAccess(req, 'write', warehouseId);
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const warehouse = await WarehouseLocation.findById(warehouseId).select('code type').lean();
    if (!warehouse || warehouse.type !== 'warehouse') throw AppError.notFound('Warehouse');
    if (!req.file?.buffer?.length) throw AppError.badRequest('Upload a master sheet (.xlsx).');
    const ext = req.file.originalname.split('.').pop()?.toLowerCase();
    if (ext !== 'xlsx') throw AppError.badRequest('Only .xlsx files are supported. Save .xls files as .xlsx first.');
    const result = await importSkuMasterForWarehouse(req.file.buffer, warehouseId);
    await auditWarehouseStock(req, 'mastersheet_import', warehouseId, {
      warehouse: warehouse.code,
      stocked: result.stocked ?? 0,
      created: result.created,
      updated: result.updated,
      failed: result.errors.length,
    });
    emitOpsUpdate('inventory', { event: 'warehouse_mastersheet', warehouseId });
    res.json(ResponseFormatter.success(result, 'Master sheet applied to this warehouse'));
  } catch (err) { next(err); }
});

router.put(
  '/warehouse-inventory/:id',
  validate(inventoryIdParamsSchema, 'params'),
  validate(updateWarehouseInventorySchema),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { WarehouseInventory } = await import('../products/store-inventory.model');
      const input = req.body as UpdateWarehouseInventoryInput;
      const existing = await WarehouseInventory.findById(req.params.id).lean();
      if (!existing) throw AppError.notFound('Warehouse inventory record');
      await assertWarehouseAccess(req, 'write', String(existing.warehouseId));
      const filter: Record<string, unknown> = { _id: existing._id };
      if (input.quantity !== undefined) filter.reservedQty = { $lte: input.quantity };
      const item = await WarehouseInventory.findOneAndUpdate(filter, { $set: input }, { new: true, runValidators: true }).lean();
      if (!item) throw AppError.conflict(`Stock can't go below the ${existing.reservedQty} unit(s) already reserved`);
      const changes = Object.fromEntries(
        Object.entries(input)
          .filter(([k, v]) => (existing as unknown as Record<string, unknown>)[k] !== v)
          .map(([k, v]) => [k, { from: (existing as unknown as Record<string, unknown>)[k], to: v }]),
      );
      if (Object.keys(changes).length) {
        await auditWarehouseStock(req, 'stock_update', String(existing._id), { productId: String(existing.productId), changes });
      }
      emitOpsUpdate('inventory', { event: 'warehouse_stock_update', warehouseId: String(existing.warehouseId) });
      res.json(ResponseFormatter.success(item));
    } catch (err) { next(err); }
  },
);

router.delete('/warehouse-inventory/:id', validate(inventoryIdParamsSchema, 'params'), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { WarehouseInventory } = await import('../products/store-inventory.model');
    const { WDTransferRequest } = await import('../warehouse/warehouse.models');
    const existing = await WarehouseInventory.findById(req.params.id).lean();
    if (!existing) throw AppError.notFound('Warehouse inventory record');
    await assertWarehouseAccess(req, 'write', String(existing.warehouseId));
    const openRequests = await WDTransferRequest.countDocuments({
      warehouse_id: existing.warehouseId,
      status: { $in: OPEN_WD_STATUSES },
      'items.product_id': existing.productId,
    });
    if (openRequests) {
      throw AppError.conflict(`${openRequests} open goods request${openRequests === 1 ? '' : 's'} still need this product. Dispatch or reject them first.`);
    }
    const removed = await WarehouseInventory.deleteOne({ _id: existing._id, reservedQty: { $lte: 0 } });
    if (removed.deletedCount === 0) throw AppError.conflict('This product has reserved stock and cannot be removed');
    await auditWarehouseStock(req, 'stock_remove', String(existing._id), {
      productId: String(existing.productId), quantity: existing.quantity,
    }, 'warning');
    emitOpsUpdate('inventory', { event: 'warehouse_stock_remove', warehouseId: String(existing.warehouseId) });
    res.json(ResponseFormatter.success(null, 'Product removed from warehouse'));
  } catch (err) { next(err); }
});

router.get('/delivery-zones', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { Zone } = await import('./master-data.model');
    const items = await Zone.find({ isActive: true }).sort({ name: 1 }).lean();
    res.json(ResponseFormatter.success(items));
  } catch (err) { next(err); }
});

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toStoreObjectIds(ids: string[]): mongoose.Types.ObjectId[] {
  return ids.filter(isObjectId).map((id) => new mongoose.Types.ObjectId(id));
}

router.get('/inventories/summary', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const match: Record<string, unknown> = {};
    const scoped = await darkStoreCandidates(req);
    if (scoped !== null) match.storeId = { $in: toStoreObjectIds(scoped) };
    const rows = await StoreInventory.aggregate<{ _id: mongoose.Types.ObjectId; count: number }>([
      { $match: match },
      { $group: { _id: '$storeId', count: { $sum: 1 } } },
    ]);
    res.json(ResponseFormatter.success({
      counts: rows.map((row) => ({ storeId: String(row._id), count: row.count })),
    }));
  } catch (err) { next(err); }
});

router.post('/inventories/mastersheet', uploadMiddleware, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const storeId = String(req.body?.storeId || req.query.storeId || '').trim();
    if (!isObjectId(storeId)) throw AppError.badRequest('Select a dark store before uploading the master sheet.');
    await assertDarkStoreAccess(req, storeId);
    const { DarkStore } = await import('../store/dark-store.model');
    if (!(await DarkStore.exists({ _id: storeId }))) throw AppError.notFound('Dark store');
    if (!req.file?.buffer?.length) throw AppError.badRequest('Upload a master sheet (.xlsx).');
    const ext = req.file.originalname.split('.').pop()?.toLowerCase();
    if (ext !== 'xlsx') throw AppError.badRequest('Only .xlsx files are supported. Save .xls files as .xlsx first.');
    const result = await importSkuMasterForDarkStore(req.file.buffer, storeId);
    emitOpsUpdate('inventory', { event: 'store_mastersheet', storeId });
    emitOpsUpdate('darkstore', { event: 'store_mastersheet', storeId });
    res.json(ResponseFormatter.success(result, 'Master sheet applied to this dark store'));
  } catch (err) { next(err); }
});

router.get('/inventories', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const { Product } = await import('../products/products.model');
    const { DarkStore } = await import('../store/dark-store.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(1000, parseInt(req.query.limit as string, 10) || 500);
    const { storeId, q } = req.query as Record<string, string>;
    let query: Record<string, unknown> = {};
    const scoped = await darkStoreCandidates(req);
    if (scoped !== null) query.storeId = { $in: toStoreObjectIds(scoped) };
    if (storeId) {
      if (!isObjectId(storeId)) throw AppError.badRequest('Invalid storeId');
      await assertDarkStoreAccess(req, storeId);
      query.storeId = new mongoose.Types.ObjectId(storeId);
    }
    const search = String(q || '').trim();
    if (search) {
      const matches = await Product.find({
        $or: [
          { name: { $regex: escapeRegex(search), $options: 'i' } },
          { sku: { $regex: escapeRegex(search), $options: 'i' } },
        ],
      }).select('_id').limit(1000).lean();
      query.productId = { $in: matches.map((product) => product._id) };
    }
    const liveOnly = req.query.live === '1' || req.query.live === 'true';
    if (liveOnly) {
      query = {
        $and: [
          query,
          {
            $or: [
              { quantity: { $gt: 0 } },
              { reservedQty: { $gt: 0 } },
              { $expr: { $gt: ['$updatedAt', { $add: ['$createdAt', 1000] }] } },
            ],
          },
        ],
      };
    }
    const [items, total, liveStats] = await Promise.all([
      StoreInventory.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      StoreInventory.countDocuments(query),
      liveOnly
        ? StoreInventory.aggregate<{ skus: number; reserved: number; outOfStock: number; lowStock: number; availableSkus: number }>([
            { $match: query },
            {
              $group: {
                _id: null,
                skus: { $sum: 1 },
                reserved: { $sum: '$reservedQty' },
                outOfStock: {
                  $sum: { $cond: [{ $lte: [{ $subtract: ['$quantity', '$reservedQty'] }, 0] }, 1, 0] },
                },
                lowStock: {
                  $sum: {
                    $cond: [{
                      $and: [
                        { $gt: [{ $subtract: ['$quantity', '$reservedQty'] }, 0] },
                        { $lte: [{ $subtract: ['$quantity', '$reservedQty'] }, '$lowStockThreshold'] },
                      ],
                    }, 1, 0],
                  },
                },
                availableSkus: {
                  $sum: {
                    $cond: [{
                      $and: [
                        { $eq: ['$isAvailable', true] },
                        { $gt: [{ $subtract: ['$quantity', '$reservedQty'] }, 0] },
                      ],
                    }, 1, 0],
                  },
                },
              },
            },
          ])
        : Promise.resolve([]),
    ]);
    const productIds = [...new Set(items.map((i) => String(i.productId)))];
    const storeIds = [...new Set(items.map((i) => String(i.storeId)))];
    const [products, stores] = await Promise.all([
      Product.find({ _id: { $in: productIds } }).select('name sku price mrp imageUrl thumbnailUrl status').lean(),
      DarkStore.find({ _id: { $in: storeIds } }).select('name code').lean(),
    ]);
    const productMap = Object.fromEntries(products.map((p) => [String(p._id), p]));
    const storeMap = Object.fromEntries(stores.map((s) => [String(s._id), s]));
    const enriched = items.map((i) => ({
      ...i,
      product: productMap[String(i.productId)] ?? null,
      store: storeMap[String(i.storeId)] ?? null,
    }));
    const stats = liveStats[0];
    res.json(ResponseFormatter.success({
      items: enriched,
      total,
      page,
      limit,
      ...(stats ? {
        live: {
          skus: stats.skus,
          available: stats.availableSkus,
          reserved: stats.reserved,
          outOfStock: stats.outOfStock,
          lowStock: stats.lowStock,
        },
      } : {}),
    }));
  } catch (err) { next(err); }
});

function bulkStockActor(req: Request): BulkStockActor {
  return {
    adminId: req.user?.userId,
    storeCandidates: null,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') || undefined,
  };
}

async function bulkStockActorWithScope(req: Request): Promise<BulkStockActor> {
  const actor = bulkStockActor(req);
  actor.storeCandidates = await darkStoreCandidates(req);
  return actor;
}

router.post('/inventories/bulk-load/preview', validate(bulkStockPreviewSchema), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const input = req.body as BulkStockPreviewInput;
    if (input.warehouseId) await assertWarehouseAccess(req, 'read', input.warehouseId);
    const preview = await previewBulkStockLoad(input, await bulkStockActorWithScope(req));
    res.json(ResponseFormatter.success(preview));
  } catch (err) { next(err); }
});

router.post('/inventories/bulk-load', validate(bulkStockLoadSchema), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const input = req.body as BulkStockLoadInput;
    if (input.warehouseId) await assertWarehouseAccess(req, 'read', input.warehouseId);
    const job = await applyBulkStockLoad(input, await bulkStockActorWithScope(req));
    const status = job.status === 'running' ? 202 : 200;
    const message = job.status === 'completed'
      ? 'Stock updated'
      : job.status === 'failed'
        ? 'Stock load failed'
        : 'Stock load started';
    res.status(status).json(ResponseFormatter.success(job, message));
  } catch (err) { next(err); }
});

router.get(
  '/inventories/bulk-load/:jobId',
  validate(bulkStockJobParamsSchema, 'params'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const job = await getBulkStockJob(String(req.params.jobId), await bulkStockActorWithScope(req));
      res.json(ResponseFormatter.success(job));
    } catch (err) { next(err); }
  },
);

router.get('/inventories/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const item = await StoreInventory.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Inventory not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

router.post('/inventories', validate(addStoreInventorySchema), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const { Product } = await import('../products/products.model');
    const { DarkStore } = await import('../store/dark-store.model');
    const input = req.body as AddStoreInventoryInput;
    await assertDarkStoreAccess(req, input.storeId);
    const [store, product] = await Promise.all([
      DarkStore.exists({ _id: input.storeId }),
      Product.exists({ _id: input.productId }),
    ]);
    if (!store) throw AppError.notFound('Dark store');
    if (!product) throw AppError.notFound('Product');
    if (await StoreInventory.exists({ storeId: input.storeId, productId: input.productId })) {
      throw AppError.conflict('This product is already added to this dark store');
    }
    const item = await StoreInventory.create({ ...input, reservedQty: 0 });
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

router.put(
  '/inventories/:id',
  validate(inventoryIdParamsSchema, 'params'),
  validate(updateStoreInventorySchema),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { StoreInventory } = await import('../products/store-inventory.model');
      const input = req.body as UpdateStoreInventoryInput;
      const existing = await StoreInventory.findById(req.params.id).lean();
      if (!existing) throw AppError.notFound('Inventory');
      await assertDarkStoreAccess(req, String(existing.storeId));
      const filter: Record<string, unknown> = { _id: existing._id };
      if (input.quantity !== undefined) filter.reservedQty = { $lte: input.quantity };
      const item = await StoreInventory.findOneAndUpdate(filter, { $set: input }, { new: true, runValidators: true }).lean();
      if (!item) {
        throw AppError.conflict(`Stock can't go below the ${existing.reservedQty} unit(s) reserved by open orders`);
      }
      res.json(ResponseFormatter.success(item));
    } catch (err) { next(err); }
  },
);

router.delete('/inventories/:id', validate(inventoryIdParamsSchema, 'params'), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const existing = await StoreInventory.findById(req.params.id).select('storeId reservedQty').lean();
    if (!existing) throw AppError.notFound('Inventory');
    await assertDarkStoreAccess(req, String(existing.storeId));
    const removed = await StoreInventory.deleteOne({ _id: existing._id, reservedQty: { $lte: 0 } });
    if (removed.deletedCount === 0) {
      throw AppError.conflict('This product has stock reserved by open orders. Fulfil or cancel those orders first.');
    }
    res.json(ResponseFormatter.success(null, 'Product removed from dark store'));
  } catch (err) { next(err); }
});

router.get('/stock-movements', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const items = await StoreInventory.find().sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean();
    res.json(ResponseFormatter.success(items));
  } catch (err) { next(err); }
});

router.get('/grns', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { GRN } = await import('../warehouse/warehouse.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const [items, total] = await Promise.all([
      GRN.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      GRN.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/grns/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { GRN } = await import('../warehouse/warehouse.models');
    const item = await GRN.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'GRN not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

router.get('/putaway', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { PutawayTask } = await import('../production/production.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const [items, total] = await Promise.all([
      PutawayTask.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PutawayTask.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/bins', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { Shelf } = await import('../production/production.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const [items, total] = await Promise.all([
      Shelf.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Shelf.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/bins/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { Shelf } = await import('../production/production.models');
    const item = await Shelf.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Bin not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

export default router;
