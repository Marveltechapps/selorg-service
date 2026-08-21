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
