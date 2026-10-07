import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import * as service from './stall-manager.service';
import { emitOpsUpdate } from '../../services/realtime.service';
import { assertDarkStoreAccess, darkStoreCandidates } from '../admin/staff-scope';
import type { Actor } from '../stall-network/stall-network.service';
import type { AssignStallsInput, CreateManagerInput, CreateStallInput, RecordInput, UpdateManagerInput, UpdateStallInput } from './stall-manager.validation';

function actor(req: Request): Actor {
  const user = req.user as { userId?: string; name?: string; email?: string } | undefined;
  return { userId: user?.userId, name: user?.name || user?.email || 'Admin', ip: req.ip, userAgent: req.get?.('user-agent') };
}

const changed = (req: Request) => emitOpsUpdate('stall-network', { by: actor(req).name });

/**
 * Location scope for the container-stall admin pages. A store-scoped caller (an Operations Admin
 * restricted to a store group) only sees and changes stalls, managers and records of its own
 * dark stores. Rows that carry no store reference are withheld. `null` = network-wide caller.
 */
async function inScope(req: Request): Promise<((row: Record<string, unknown>) => boolean) | null> {
  const candidates = await darkStoreCandidates(req);
  if (candidates === null) return null;
  const own = new Set(candidates.map((v) => v.toLowerCase()));
  return (row) =>
    ['darkStoreId', 'darkStoreCode', 'id', 'code'].some((field) => {
      const value = row[field];
      return value != null && own.has(String(value).toLowerCase());
    });
}

async function scoped<T>(req: Request, rows: T[], storeOf: (row: T) => Record<string, unknown> = (r) => r as unknown as Record<string, unknown>): Promise<T[]> {
  const keep = await inScope(req);
  return keep ? rows.filter((row) => keep(storeOf(row))) : rows;
}

/** Refuse a write on a stall outside the caller's stores. */
async function assertStallsInScope(req: Request, stallIds: string[]): Promise<void> {
  if ((await darkStoreCandidates(req)) === null) return;
  const { ContainerStall } = await import('./stall.model');
  const stalls = await ContainerStall.find({ _id: { $in: stallIds.filter((id) => /^[a-f0-9]{24}$/i.test(id)) } }).select('darkStoreId darkStoreCode').lean();
  if (stalls.length !== stallIds.length) throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
  for (const s of stalls) await assertDarkStoreAccess(req, String(s.darkStoreId), s.darkStoreCode);
}

/** Refuse a write on a stall manager whose stalls are outside the caller's stores. */
async function assertManagerInScope(req: Request, managerId: string): Promise<void> {
  if ((await darkStoreCandidates(req)) === null) return;
  const managers = (await service.listManagers()) as unknown as Array<Record<string, unknown>>;
  const manager = managers.find((m) => String(m.id ?? m._id) === managerId);
  const keep = await inScope(req);
  if (!manager || !keep || !keep(manager)) throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
}

function emailOf(req: Request): string {
  const email = req.user?.email?.toLowerCase().trim();
  if (!email) throw AppError.unauthorized('Authentication required');
  return email;
}

export async function listDarkStores(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await scoped(req, await service.listDarkStores())));
  } catch (err) {
    next(err);
  }
}

export async function listStalls(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await scoped(req, await service.listStalls())));
  } catch (err) {
    next(err);
  }
}

export async function createStall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertDarkStoreAccess(req, (req.body as CreateStallInput).darkStoreId);
    res.status(201).json(ResponseFormatter.success(await service.createStall(req.body as CreateStallInput)));
  } catch (err) {
    next(err);
  }
}

export async function updateStall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = req.body as UpdateStallInput;
    await assertStallsInScope(req, [req.params.stallId]);
    res.json(ResponseFormatter.success(await service.updateStallStatus(req.params.stallId, body.status, actor(req))));
    changed(req);
  } catch (err) {
    next(err);
  }
}

export async function listManagers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await scoped(req, await service.listManagers())));
  } catch (err) {
    next(err);
  }
}

export async function createManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertStallsInScope(req, (req.body as CreateManagerInput).stallIds ?? []);
    res.status(201).json(ResponseFormatter.success(await service.createManager(req.body as CreateManagerInput, actor(req))));
    changed(req);
  } catch (err) {
    next(err);
  }
}

export async function assignStalls(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertManagerInScope(req, req.params.managerId);
    await assertStallsInScope(req, (req.body as AssignStallsInput).stallIds ?? []);
    res.json(ResponseFormatter.success(await service.assignStalls(req.params.managerId, req.body as AssignStallsInput, actor(req))));
    changed(req);
  } catch (err) {
    next(err);
  }
}

export async function deleteManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertManagerInScope(req, req.params.managerId);
    res.json(ResponseFormatter.success(await service.deleteManager(req.params.managerId, actor(req))));
    changed(req);
  } catch (err) {
    next(err);
  }
}

export async function deleteStall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertStallsInScope(req, [req.params.stallId]);
    res.json(ResponseFormatter.success(await service.deleteStall(req.params.stallId)));
  } catch (err) {
    next(err);
  }
}

export async function updateManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertManagerInScope(req, req.params.managerId);
    res.json(ResponseFormatter.success(await service.updateManager(req.params.managerId, req.body as UpdateManagerInput, actor(req))));
    changed(req);
  } catch (err) {
    next(err);
  }
}

export async function listRecords(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const darkStoreId = typeof req.query.darkStoreId === 'string' ? req.query.darkStoreId : undefined;
    const stallId = typeof req.query.stallId === 'string' ? req.query.stallId : undefined;
    if (darkStoreId) await assertDarkStoreAccess(req, darkStoreId);
    const records = await service.listRecords({ darkStoreId, stallId });
    res.json(ResponseFormatter.success(Array.isArray(records) ? await scoped(req, records as unknown as Array<Record<string, unknown>>) : records));
  } catch (err) {
    next(err);
  }
}

export async function deleteRecord(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if ((await darkStoreCandidates(req)) !== null) {
      const { StallCustomerRecord } = await import('./stall.model');
      const record = await StallCustomerRecord.findById(req.params.recordId).select('darkStoreId darkStoreCode').lean();
      if (!record) throw AppError.notFound('Record');
      await assertDarkStoreAccess(req, String(record.darkStoreId), record.darkStoreCode);
    }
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
