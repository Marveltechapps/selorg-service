import { Router, type Request, type Response, type NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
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

const router = Router();
const isObjectId = (v: string) => /^[a-f0-9]{24}$/i.test(v);

// ── Warehouse Inventory ───────────────────────────────────────────────────────

router.get('/warehouse-inventory', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { WarehouseInventory } = await import('../products/store-inventory.model');
    const { Product } = await import('../products/products.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const { warehouseId } = req.query as Record<string, string>;
    const query: Record<string, unknown> = {};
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
    const [items, total] = await Promise.all([
      WarehouseInventory.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      WarehouseInventory.countDocuments(query),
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
    res.json(ResponseFormatter.success({ items: enriched, total, page, limit }));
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
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err) {
    if ((err as { code?: number }).code === 11000) { next(AppError.conflict('This product is already stocked at this warehouse')); return; }
    next(err);
  }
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

router.get('/inventories', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const { Product } = await import('../products/products.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const { storeId } = req.query as Record<string, string>;
    const query: Record<string, unknown> = {};
    const scoped = await darkStoreCandidates(req);
    if (scoped !== null) query.storeId = { $in: scoped.filter(isObjectId) };
    if (storeId) {
      if (!isObjectId(storeId)) throw AppError.badRequest('Invalid storeId');
      await assertDarkStoreAccess(req, storeId);
      query.storeId = storeId;
    }
    const [items, total] = await Promise.all([
      StoreInventory.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      StoreInventory.countDocuments(query),
    ]);
    // Enrich with product details
    const productIds = [...new Set(items.map((i) => String(i.productId)))];
    const products = await Product.find({ _id: { $in: productIds } }).select('name sku price mrp imageUrl thumbnailUrl status').lean();
    const productMap = Object.fromEntries(products.map((p) => [String(p._id), p]));
    const enriched = items.map((i) => ({ ...i, product: productMap[String(i.productId)] ?? null }));
    res.json(ResponseFormatter.success({ items: enriched, total, page, limit }));
  } catch (err) { next(err); }
});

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
