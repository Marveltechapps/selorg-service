import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import * as storeWarehouseService from './store-warehouse.service';

export async function listStores(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { search, status, cityId, zoneId, type, page, limit } = req.query as Record<string, string | undefined>;
    const result = await storeWarehouseService.listStores({ search, status, cityId, zoneId, type, page, limit });
    res.json({ success: true, data: result.data, pagination: result.pagination });
  } catch (err) {
    next(err);
  }
}

export async function getStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await storeWarehouseService.getStore(req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function createStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json(ResponseFormatter.success(await storeWarehouseService.createStore(req.body as storeWarehouseService.StoreInput)));
  } catch (err) {
    next(err);
  }
}

export async function updateStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await storeWarehouseService.updateStore(req.params.id, req.body as storeWarehouseService.StoreInput)));
  } catch (err) {
    next(err);
  }
}

export async function deleteStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await storeWarehouseService.deleteStore(req.params.id);
    res.json(ResponseFormatter.success(null, result.message));
  } catch (err) {
    next(err);
  }
}

export async function listWarehouses(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { search, status, page, limit } = req.query as Record<string, string | undefined>;
    const result = await storeWarehouseService.listWarehouses({ search, status, page, limit });
    res.json({ success: true, data: result.data, pagination: result.pagination });
  } catch (err) {
    next(err);
  }
}

export async function getWarehouse(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await storeWarehouseService.getWarehouse(req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function createWarehouse(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json(ResponseFormatter.success(await storeWarehouseService.createWarehouse(req.body as storeWarehouseService.StoreInput)));
  } catch (err) {
    next(err);
  }
}

export async function updateWarehouse(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await storeWarehouseService.updateWarehouse(req.params.id, req.body as storeWarehouseService.StoreInput)));
  } catch (err) {
    next(err);
  }
}

export async function deleteWarehouse(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await storeWarehouseService.deleteWarehouse(req.params.id);
    res.json(ResponseFormatter.success(null, result.message));
  } catch (err) {
    next(err);
  }
}

export async function getStorePerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await storeWarehouseService.getStorePerformance()));
  } catch (err) {
    next(err);
  }
}

export async function getStoreStats(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await storeWarehouseService.getStoreStats()));
  } catch (err) {
    next(err);
  }
}

// ── Staff CRUD ───────────────────────────────────────────────────────────────

export async function listStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Staff } = await import('../warehouse/warehouse.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string, 10) || 20);
    const [items, total] = await Promise.all([
      Staff.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Staff.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
}

export async function getStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Staff } = await import('../warehouse/warehouse.models');
    const item = await Staff.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Staff not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function createStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Staff } = await import('../warehouse/warehouse.models');
    const item = await Staff.create(req.body);
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function updateStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Staff } = await import('../warehouse/warehouse.models');
    const body = { ...req.body };
    delete body._id;
    const item = await Staff.findByIdAndUpdate(req.params.id, { $set: body }, { new: true }).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Staff not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function deleteStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Staff } = await import('../warehouse/warehouse.models');
    await Staff.findByIdAndDelete(req.params.id);
    res.json(ResponseFormatter.success(null, 'Staff deleted'));
  } catch (err) { next(err); }
}
