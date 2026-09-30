import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import * as service from './stall-manager.service';
import type { CreateManagerInput, CreateStallInput, RecordInput, UpdateManagerInput, UpdateStallInput } from './stall-manager.validation';

function emailOf(req: Request): string {
  const email = req.user?.email?.toLowerCase().trim();
  if (!email) throw AppError.unauthorized('Authentication required');
  return email;
}

export async function listDarkStores(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.listDarkStores()));
  } catch (err) {
    next(err);
  }
}

export async function listStalls(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.listStalls()));
  } catch (err) {
    next(err);
  }
}

export async function createStall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json(ResponseFormatter.success(await service.createStall(req.body as CreateStallInput)));
  } catch (err) {
    next(err);
  }
}

export async function updateStall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = req.body as UpdateStallInput;
    res.json(ResponseFormatter.success(await service.updateStallStatus(req.params.stallId, body.status)));
  } catch (err) {
    next(err);
  }
}

export async function listManagers(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.listManagers()));
  } catch (err) {
    next(err);
  }
}

export async function createManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json(ResponseFormatter.success(await service.createManager(req.body as CreateManagerInput)));
  } catch (err) {
    next(err);
  }
}

export async function deleteManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.deleteManager(req.params.managerId)));
  } catch (err) {
    next(err);
  }
}

export async function deleteStall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.deleteStall(req.params.stallId)));
  } catch (err) {
    next(err);
  }
}

export async function updateManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.updateManager(req.params.managerId, req.body as UpdateManagerInput)));
  } catch (err) {
    next(err);
  }
}

export async function listRecords(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const darkStoreId = typeof req.query.darkStoreId === 'string' ? req.query.darkStoreId : undefined;
    const stallId = typeof req.query.stallId === 'string' ? req.query.stallId : undefined;
    res.json(ResponseFormatter.success(await service.listRecords({ darkStoreId, stallId })));
  } catch (err) {
    next(err);
  }
}

export async function deleteRecord(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.deleteRecordAsAdmin(req.params.recordId)));
  } catch (err) {
    next(err);
  }
}

export async function myDashboard(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.getMyDashboard(emailOf(req))));
  } catch (err) {
    next(err);
  }
}

export async function myRecords(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.listMyRecords(emailOf(req))));
  } catch (err) {
    next(err);
  }
}

export async function createMyRecord(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json(ResponseFormatter.success(await service.createMyRecord(emailOf(req), req.body as RecordInput)));
  } catch (err) {
    next(err);
  }
}

export async function updateMyRecord(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.updateMyRecord(emailOf(req), req.params.recordId, req.body as RecordInput)));
  } catch (err) {
    next(err);
  }
}

export async function deleteMyRecord(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await service.deleteMyRecord(emailOf(req), req.params.recordId)));
  } catch (err) {
    next(err);
  }
}
