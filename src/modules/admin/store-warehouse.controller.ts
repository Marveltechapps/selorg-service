import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import * as storeWarehouseService from './store-warehouse.service';
import { AppError } from '../../utils/AppError';
import { assertDarkStoreAccess, assertWarehouseAccess, darkStoreCandidates, ownWarehouseCandidates, warehouseCandidates } from './staff-scope';
import type { CreateDarkStoreUserInput, UpdateDarkStoreUserInput } from './darkstore-users.validation';
import { recordAuditLog } from '../../services/audit.service';
import { emitOpsUpdate } from '../../services/realtime.service';
import { buildStoreTeams } from '../store/store.controller';
import {
  warehouseRuleIssues,
  type CreateWarehouseLocationInput,
  type CreateWarehouseUserInput,
  type UpdateWarehouseLocationInput,
  type UpdateWarehouseUserInput,
} from './warehouse-admin.validation';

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
    const body = { ...(req.body as Record<string, unknown>) };
    delete body._id;
    delete body.createdAt;
    delete body.updatedAt;
    delete body.createdBy;
    delete body.__v;
    if (!body.id) body.id = `STF-${Date.now()}`;
    const item = await Staff.create(body);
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

// ── Warehouse User Mappings ──────────────────────────────────────────────────

export async function listWarehouseUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseStaffMapping, WarehouseLocation } = await import('../warehouse/warehouse.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string, 10) || 50);
    const filter: Record<string, unknown> = {};
    // Location scope: a warehouse manager only sees staff of their own warehouse(s).
    const allowed = await ownWarehouseCandidates(req);
    const allowedIds = allowed === null ? null : allowed.filter((v) => /^[a-f0-9]{24}$/i.test(v));
    if (req.query.warehouseId) {
      const requested = String(req.query.warehouseId);
      if (allowedIds !== null && !allowedIds.includes(requested)) {
        throw AppError.forbidden('You do not have access to this warehouse.', 'SCOPE_VIOLATION');
      }
      filter.warehouseId = requested;
    } else if (allowedIds !== null) {
      filter.warehouseId = { $in: allowedIds };
    }
    const [items, total] = await Promise.all([
      WarehouseStaffMapping.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      WarehouseStaffMapping.countDocuments(filter),
    ]);
    const warehouseIds = [...new Set(items.map((i) => String(i.warehouseId)))];
    const warehouses = await WarehouseLocation.find({ _id: { $in: warehouseIds } }).select('name code').lean();
    const whMap = Object.fromEntries(warehouses.map((w) => [String(w._id), w]));
    const enriched = items.map((i) => ({
      ...i,
      warehouseName: whMap[String(i.warehouseId)]?.name ?? null,
      warehouseCode: whMap[String(i.warehouseId)]?.code ?? null,
    }));
    res.json(ResponseFormatter.success({ items: enriched, total, page, limit }));
  } catch (err) { next(err); }
}

export async function getWarehouseUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseStaffMapping } = await import('../warehouse/warehouse.models');
    const item = await WarehouseStaffMapping.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Warehouse user mapping not found' }); return; }
    await assertWarehouseAccess(req, 'write', String(item.warehouseId));
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

async function assertWarehouseStaffUnique(
  warehouseId: string,
  email: string | undefined,
  role: string | undefined,
  excludeId?: unknown,
): Promise<void> {
  const { WarehouseStaffMapping } = await import('../warehouse/warehouse.models');
  const notSelf = excludeId ? { _id: { $ne: excludeId } } : {};
  if (email && (await WarehouseStaffMapping.exists({ warehouseId, email, ...notSelf }))) {
    throw AppError.conflict('A staff member with this email already exists in this warehouse');
  }
  if (role === 'manager' && (await WarehouseStaffMapping.exists({ warehouseId, role: 'manager', ...notSelf }))) {
    throw AppError.conflict('This warehouse already has a manager. Only one manager is allowed per warehouse.');
  }
}

function auditWarehouse(
  req: Request,
  module: 'wh-create' | 'wh-users',
  action: string,
  entityType: string,
  entityId: string,
  details: Record<string, unknown>,
  severity?: 'warning',
) {
  return recordAuditLog({
    module,
    action,
    entityType,
    entityId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details,
  });
}

function changedFields<T extends Record<string, unknown>>(before: T, patch: Partial<T>): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [key, to] of Object.entries(patch)) {
    if (to !== undefined && before[key] !== to) changes[key] = { from: before[key], to };
  }
  return changes;
}

export async function createWarehouseUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseStaffMapping, WarehouseLocation } = await import('../warehouse/warehouse.models');
    const input = req.body as CreateWarehouseUserInput;
    await assertWarehouseAccess(req, 'write', String(input.warehouseId));
    const warehouse = await WarehouseLocation.findById(input.warehouseId).select('code type').lean();
    if (!warehouse || warehouse.type !== 'warehouse') throw AppError.notFound('Warehouse');
    await assertWarehouseStaffUnique(input.warehouseId, input.email, input.role);
    const item = await WarehouseStaffMapping.create({ ...input, userId: input.userId || undefined });
    await auditWarehouse(req, 'wh-users', 'staff_create', 'WarehouseStaffMapping', String(item._id), {
      warehouse: warehouse.code, name: item.name, email: item.email, role: item.role, shift: item.shift,
    });
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      next(AppError.conflict('A staff member with this email already exists in this warehouse')); return;
    }
    next(err);
  }
}

export async function updateWarehouseUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseStaffMapping } = await import('../warehouse/warehouse.models');
    const input = req.body as UpdateWarehouseUserInput;
    const existing = await WarehouseStaffMapping.findById(req.params.id).lean();
    if (!existing) throw AppError.notFound('Warehouse staff member');
    const warehouseId = String(existing.warehouseId);
    await assertWarehouseAccess(req, 'write', warehouseId);
    // Moving staff to another warehouse needs access to the destination too.
    if ((input as { warehouseId?: string }).warehouseId) {
      await assertWarehouseAccess(req, 'write', String((input as { warehouseId?: string }).warehouseId));
    }
    const emailChanged = input.email !== undefined && input.email !== existing.email;
    const becomesManager = input.role === 'manager' && existing.role !== 'manager';
    if (emailChanged || becomesManager) {
      await assertWarehouseStaffUnique(warehouseId, emailChanged ? input.email : undefined, becomesManager ? 'manager' : undefined, existing._id);
    }
    const item = await WarehouseStaffMapping.findByIdAndUpdate(existing._id, { $set: input }, { new: true, runValidators: true }).lean();
    const changes = changedFields(existing as unknown as Record<string, unknown>, input);
    if (Object.keys(changes).length) {
      await auditWarehouse(req, 'wh-users', 'staff_update', 'WarehouseStaffMapping', String(existing._id), { name: existing.name, changes });
    }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function deleteWarehouseUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseStaffMapping } = await import('../warehouse/warehouse.models');
    // Check scope before deleting — never remove a record the caller may not see.
    const found = await WarehouseStaffMapping.findById(req.params.id).select('warehouseId').lean();
    if (!found) throw AppError.notFound('Warehouse staff member');
    await assertWarehouseAccess(req, 'write', String(found.warehouseId));
    const existing = await WarehouseStaffMapping.findByIdAndDelete(req.params.id).lean();
    if (!existing) throw AppError.notFound('Warehouse staff member');
    await auditWarehouse(req, 'wh-users', 'staff_delete', 'WarehouseStaffMapping', String(existing._id), {
      name: existing.name, email: existing.email, role: existing.role,
    }, 'warning');
    res.json(ResponseFormatter.success(null, 'Warehouse staff member removed'));
  } catch (err) { next(err); }
}

// ── Dark Store Staff ──────────────────────────────────────────────────────────

function storeLookup(darkStoreId: unknown): Record<string, unknown> {
  if (!darkStoreId) return {};
  if (typeof darkStoreId === 'string') return { _id: darkStoreId };
  return { _id: darkStoreId as Record<string, unknown> };
}

export async function listDarkStoreUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { DarkStoreStaff, DarkStore } = await import('../store/dark-store.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string, 10) || 50);
    const filter: Record<string, unknown> = {};
    const scoped = await darkStoreCandidates(req);
    if (scoped !== null) filter.darkStoreId = { $in: scoped.filter((v) => /^[a-f0-9]{24}$/i.test(v)) };
    if (typeof req.query.darkStoreId === 'string' && req.query.darkStoreId) {
      await assertDarkStoreAccess(req, req.query.darkStoreId);
      filter.darkStoreId = req.query.darkStoreId;
    }
    const [items, total, liveStores, staffForLive] = await Promise.all([
      DarkStoreStaff.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      DarkStoreStaff.countDocuments(filter),
      DarkStore.find(storeLookup(filter.darkStoreId)).select('name code address location serviceRadius operatingHours contactPhone isActive').lean(),
      DarkStoreStaff.find(filter).select('darkStoreId name email phone role shift isActive').lean(),
    ]);
    const teams = await buildStoreTeams(liveStores, staffForLive);
    const storeMap = Object.fromEntries(liveStores.map((s) => [String(s._id), s]));
    const live = liveStores.flatMap((store) => {
      const id = String(store._id);
      return (teams.get(id) ?? []).map((member) => ({
        ...member,
        darkStoreId: id,
        darkStoreName: store.name,
        darkStoreCode: store.code,
      }));
    }).sort((a, b) => (
      Number(b.online) - Number(a.online)
      || Number(b.onBreak) - Number(a.onBreak)
      || a.darkStoreName.localeCompare(b.darkStoreName)
      || a.name.localeCompare(b.name)
    ));
    const presence = new Map(live.filter((member) => member.source === 'store_staff').map((member) => [member.id, member]));
    const sourceRank = { picker_app: 0, handheld: 1, login: 2, store_staff: 3 } as const;
    const seen = new Set<string>();
    const floorKey = (person: { darkStoreId: string; role: string; contact: string; id: string }) => {
      const raw = person.contact.trim().toLowerCase();
      const digits = raw.replace(/\D/g, '');
      const token = raw.includes('@') ? raw : (digits.length >= 10 ? digits.slice(-10) : raw || person.id);
      return `${person.darkStoreId}:${person.role}:${token}`;
    };
    const floor = live
      .slice()
      .sort((a, b) => sourceRank[a.source] - sourceRank[b.source])
      .filter((person) => {
        if (!person.contact) return true;
        const key = floorKey(person);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => (
        Number(b.online) - Number(a.online)
        || Number(b.onBreak) - Number(a.onBreak)
        || a.darkStoreName.localeCompare(b.darkStoreName)
        || a.name.localeCompare(b.name)
      ));
    const enriched = items.map((i) => {
      const liveMatch = presence.get(String(i._id));
      return {
        ...i,
        darkStoreName: storeMap[String(i.darkStoreId)]?.name ?? null,
        darkStoreCode: storeMap[String(i.darkStoreId)]?.code ?? null,
        online: Boolean(liveMatch?.online),
        onBreak: Boolean(liveMatch?.onBreak),
      };
    });
    res.json(ResponseFormatter.success({ items: enriched, total, page, limit, live: floor }));
  } catch (err) { next(err); }
}

export async function createDarkStoreUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { DarkStoreStaff, DarkStore } = await import('../store/dark-store.model');
    const input = req.body as CreateDarkStoreUserInput;
    await assertDarkStoreAccess(req, input.darkStoreId);
    if (!(await DarkStore.exists({ _id: input.darkStoreId }))) throw AppError.notFound('Dark store');
    await assertDarkStoreStaffUnique(input.darkStoreId, input.email, input.role);
    const item = await DarkStoreStaff.create(input);
    emitOpsUpdate('darkstore', { event: 'staff_created' });
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function updateDarkStoreUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { DarkStoreStaff } = await import('../store/dark-store.model');
    const input = req.body as UpdateDarkStoreUserInput;
    const existing = await DarkStoreStaff.findById(req.params.id).lean();
    if (!existing) throw AppError.notFound('Dark store staff');
    const darkStoreId = String(existing.darkStoreId);
    await assertDarkStoreAccess(req, darkStoreId);
    const emailChanged = input.email !== undefined && input.email !== existing.email;
    const becomesManager = input.role === 'manager' && existing.role !== 'manager';
    if (emailChanged || becomesManager) {
      await assertDarkStoreStaffUnique(darkStoreId, emailChanged ? input.email : undefined, becomesManager ? 'manager' : undefined, existing._id);
    }
    const item = await DarkStoreStaff.findByIdAndUpdate(existing._id, { $set: input }, { new: true, runValidators: true }).lean();
    emitOpsUpdate('darkstore', { event: 'staff_updated' });
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function deleteDarkStoreUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { DarkStoreStaff } = await import('../store/dark-store.model');
    const existing = await DarkStoreStaff.findById(req.params.id).select('darkStoreId').lean();
    if (!existing) throw AppError.notFound('Dark store staff');
    await assertDarkStoreAccess(req, String(existing.darkStoreId));
    await DarkStoreStaff.deleteOne({ _id: existing._id });
    emitOpsUpdate('darkstore', { event: 'staff_removed' });
    res.json(ResponseFormatter.success(null, 'Dark store staff removed'));
  } catch (err) { next(err); }
}

async function assertDarkStoreStaffUnique(
  darkStoreId: string,
  email: string | undefined,
  role: string | undefined,
  excludeId?: unknown,
): Promise<void> {
  const { DarkStoreStaff } = await import('../store/dark-store.model');
  const notSelf = excludeId ? { _id: { $ne: excludeId } } : {};
  if (email && (await DarkStoreStaff.exists({ darkStoreId, email, ...notSelf }))) {
    throw AppError.conflict('A staff member with this email already exists in this dark store');
  }
  if (role === 'manager' && (await DarkStoreStaff.exists({ darkStoreId, role: 'manager', ...notSelf }))) {
    throw AppError.conflict('This dark store already has a manager. Only one manager is allowed per store.');
  }
}

// ── Warehouse Locations (schema-driven CRUD) ─────────────────────────────────

export async function listWarehouseLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string, 10) || 20);
    const filter: Record<string, unknown> = {};
    if (req.query.status !== undefined) filter.status = req.query.status === 'true';
    if (req.query.type) filter.type = req.query.type;
    if (req.query.city) filter.city = { $regex: String(req.query.city), $options: 'i' };
    // Location scope: own warehouses (and, for store-scoped callers, the ones supplying their stores).
    const allowed = await warehouseCandidates(req);
    if (allowed !== null) filter._id = { $in: allowed.filter((v) => /^[a-f0-9]{24}$/i.test(v)) };
    const [items, total] = await Promise.all([
      WarehouseLocation.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      WarehouseLocation.countDocuments(filter),
    ]);
    res.json(ResponseFormatter.success({ data: items, pagination: { page, limit, total } }));
  } catch (err) { next(err); }
}

export async function getWarehouseLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const item = await WarehouseLocation.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Warehouse not found' }); return; }
    await assertWarehouseAccess(req, 'read', String(item._id), item.code);
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function createWarehouseLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const input = req.body as CreateWarehouseLocationInput;
    // Opening a new location is a network-level action, not one for a location-scoped manager.
    if ((await warehouseCandidates(req)) !== null) {
      throw AppError.forbidden('Only network-wide roles can create a warehouse.', 'SCOPE_VIOLATION');
    }
    if (await WarehouseLocation.exists({ code: input.code })) throw AppError.conflict(`Warehouse code ${input.code} already exists`);
    const item = await WarehouseLocation.create(input);
    await auditWarehouse(req, 'wh-create', 'warehouse_create', 'WarehouseLocation', String(item._id), {
      code: item.code, name: item.name, city: item.city,
    });
    res.status(201).json(ResponseFormatter.success(item));
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) { next(AppError.conflict('Warehouse code already exists')); return; }
    next(err);
  }
}

export async function updateWarehouseLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseLocation } = await import('../warehouse/warehouse.models');
    const input = req.body as UpdateWarehouseLocationInput;
    const existing = await WarehouseLocation.findById(req.params.id).lean();
    if (!existing) throw AppError.notFound('Warehouse');
    await assertWarehouseAccess(req, 'write', String(existing._id), existing.code);
    const issue = warehouseRuleIssues({ ...existing, ...input })[0];
    if (issue) throw AppError.badRequest(issue.message);
    if (input.code && input.code !== existing.code && (await WarehouseLocation.exists({ code: input.code, _id: { $ne: existing._id } }))) {
      throw AppError.conflict(`Warehouse code ${input.code} already exists`);
    }
    const item = await WarehouseLocation.findByIdAndUpdate(existing._id, { $set: input }, { new: true, runValidators: true }).lean();
    const changes = changedFields(existing as unknown as Record<string, unknown>, input);
    if (Object.keys(changes).length) {
      await auditWarehouse(req, 'wh-create', 'warehouse_update', 'WarehouseLocation', String(existing._id), { code: existing.code, changes });
    }
    res.json(ResponseFormatter.success(item));
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) { next(AppError.conflict('Warehouse code already exists')); return; }
    next(err);
  }
}

export async function deleteWarehouseLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { WarehouseLocation, WarehouseStaffMapping, WDTransferRequest } = await import('../warehouse/warehouse.models');
    const { WarehouseInventory } = await import('../products/store-inventory.model');
    const existing = await WarehouseLocation.findById(req.params.id).lean();
    if (!existing) throw AppError.notFound('Warehouse');
    if ((await warehouseCandidates(req)) !== null) {
      throw AppError.forbidden('Only network-wide roles can delete a warehouse.', 'SCOPE_VIOLATION');
    }
    const [stocked, staff, openRequests] = await Promise.all([
      WarehouseInventory.countDocuments({ warehouseId: existing._id, quantity: { $gt: 0 } }),
      WarehouseStaffMapping.countDocuments({ warehouseId: existing._id }),
      WDTransferRequest.countDocuments({ warehouse_id: existing._id, status: { $in: ['pending', 'accepted', 'packed', 'dispatched'] } }),
    ]);
    const blockers = [
      stocked && `${stocked} product${stocked === 1 ? '' : 's'} in stock`,
      staff && `${staff} staff member${staff === 1 ? '' : 's'}`,
      openRequests && `${openRequests} open goods request${openRequests === 1 ? '' : 's'}`,
    ].filter(Boolean);
    if (blockers.length) {
      throw AppError.conflict(`${existing.name} still has ${blockers.join(', ')}. Clear them or set the warehouse inactive instead.`);
    }
    await WarehouseLocation.deleteOne({ _id: existing._id });
    await WarehouseInventory.deleteMany({ warehouseId: existing._id });
    await auditWarehouse(req, 'wh-create', 'warehouse_delete', 'WarehouseLocation', String(existing._id), {
      code: existing.code, name: existing.name,
    }, 'warning');
    res.json(ResponseFormatter.success(null, 'Warehouse deleted'));
  } catch (err) { next(err); }
}