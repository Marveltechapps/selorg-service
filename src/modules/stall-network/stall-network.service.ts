import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { DarkStore } from '../store/dark-store.model';
import { AdminDirectoryUser } from '../admin/admin-directory.model';
import { ContainerStall, StallCustomerRecord, type IContainerStall, type StallStatus } from '../stall-managers/stall.model';
import { StallArea, StallEmployee, nextCode, type IStallArea, type IStallEmployee } from './stall-network.models';
import { recordAuditLog } from '../../services/audit.service';
import { sendTransactionalEmail } from '../../services/email.service';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import { STALLS_PER_DARKSTORE } from '../store/darkstore-network';
import type {
  assignEmployeeSchema,
  createAreaSchema,
  createEmployeeSchema,
  createStallSchema,
  deactivateStallSchema,
  stallStatusSchema,
  updateAreaSchema,
  updateEmployeeSchema,
  updateStallSchema,
} from './stall-network.validation';

type In<S extends z.ZodTypeAny> = z.output<S>;

export interface Actor {
  userId?: string;
  name: string;
  ip?: string;
  userAgent?: string;
}

type Change = { field: string; from: unknown; to: unknown };

const STATUS_LABEL: Record<StallStatus, string> = {
  planned: 'Planned',
  setup_pending: 'Setup pending',
  active: 'Active',
  temporarily_closed: 'Temporarily closed',
  maintenance: 'Maintenance',
  inactive: 'Inactive',
};
export const OPEN_STALL = { status: { $ne: 'inactive' } };

const oid = (id: string) => new Types.ObjectId(id);
export const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exactName = (s: string) => new RegExp(`^${escape(s.trim())}$`, 'i');

export function startOfTodayIst(): Date {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return new Date(`${day}T00:00:00+05:30`);
}
export const todayIst = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export function diff(before: Record<string, unknown>, after: Record<string, unknown>, fields: string[]): Change[] {
  return fields
    .filter((f) => after[f] !== undefined && String(before[f] ?? '') !== String(after[f] ?? ''))
    .map((f) => ({ field: f, from: before[f] ?? null, to: after[f] ?? null }));
}

export function assertFresh(doc: { updatedAt: Date }, updatedAt?: string): void {
  if (updatedAt && new Date(updatedAt).getTime() !== new Date(doc.updatedAt).getTime()) {
    throw AppError.conflict('Someone else changed this record while you were editing. Reload and try again.', 'STALE_RECORD');
  }
}

export function audit(by: Actor, action: string, entityType: string, entityId: string, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'container-stalls',
    action,
    entityType,
    entityId,
    userId: by.userId,
    ipAddress: by.ip,
    userAgent: by.userAgent,
    severity,
    details: { by: by.name, ...details },
  });
}

export function notify(to: string | undefined, subject: string, text: string): void {
  if (!to) return;
  sendTransactionalEmail({ to, subject, text }).catch((err) => logger.warn('[stall-network] email failed', { error: (err as Error)?.message }));
}

export async function managerEmail(stall: Pick<IContainerStall, 'managerUserId'>): Promise<string | undefined> {
  if (!stall.managerUserId) return undefined;
  const m = (await AdminDirectoryUser.findById(stall.managerUserId).select('email status').lean()) as { email?: string; status?: string } | null;
  return m?.status === 'active' ? m.email : undefined;
}

const hours = (s: Pick<IContainerStall, 'openTime' | 'closeTime'>) => `${s.openTime ?? '10:00'}–${s.closeTime ?? '19:00'}`;

// ═══ Areas ═══════════════════════════════════════════════════════════════════

export async function areaByStore(): Promise<Map<string, IStallArea>> {
  const areas = await StallArea.find().lean<IStallArea[]>();
  return new Map(areas.map((a) => [String(a.darkStoreId), a]));
}

export async function listDarkStoreOptions() {
  const [stores, mapped] = await Promise.all([
    DarkStore.find({ isActive: true }).sort({ code: 1 }).select('name code address').lean(),
    areaByStore(),
  ]);
  return stores.map((s) => {
    const area = mapped.get(String(s._id));
    return {
      id: String(s._id),
      code: s.code,
      name: s.name,
      city: s.address?.city ?? '',
      areaId: area ? String(area._id) : null,
      areaName: area?.name ?? null,
    };
  });
}

export async function listAreas(query: { q?: string; status?: string }) {
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.q) filter.$or = [{ name: new RegExp(escape(query.q), 'i') }, { code: new RegExp(escape(query.q), 'i') }, { darkStoreName: new RegExp(escape(query.q), 'i') }];
  const areas = await StallArea.find(filter).sort({ code: 1 }).lean<IStallArea[]>();
  const storeIds = areas.map((a) => a.darkStoreId);
  const today = startOfTodayIst();
  const [stalls, employees, recordsToday] = await Promise.all([
    ContainerStall.aggregate<{ _id: Types.ObjectId; total: number; active: number; open: number }>([
      { $match: { darkStoreId: { $in: storeIds } } },
      {
        $group: {
          _id: '$darkStoreId',
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
          open: { $sum: { $cond: [{ $ne: ['$status', 'inactive'] }, 1, 0] } },
        },
      },
    ]),
    StallEmployee.aggregate<{ _id: Types.ObjectId; n: number }>([
      { $match: { areaId: { $in: areas.map((a) => a._id) }, status: { $in: ['active', 'on_leave'] } } },
      { $group: { _id: '$areaId', n: { $sum: 1 } } },
    ]),
    StallCustomerRecord.aggregate<{ _id: Types.ObjectId; total: number; ordered: number }>([
      { $match: { darkStoreId: { $in: storeIds }, createdAt: { $gte: today } } },
      { $group: { _id: '$darkStoreId', total: { $sum: 1 }, ordered: { $sum: { $cond: ['$orderPlaced', 1, 0] } } } },
    ]),
  ]);
  const stallBy = new Map(stalls.map((s) => [String(s._id), s]));
  const empBy = new Map(employees.map((e) => [String(e._id), e.n]));
  const recBy = new Map(recordsToday.map((r) => [String(r._id), r]));

  const rows = areas.map((a) => {
    const st = stallBy.get(String(a.darkStoreId));
    const rec = recBy.get(String(a.darkStoreId));
    const open = st?.open ?? 0;
    return {
      id: String(a._id),
      code: a.code,
      name: a.name,
      darkStoreId: String(a.darkStoreId),
      darkStore: `${a.darkStoreCode} · ${a.darkStoreName}`,
      city: a.city,
      targetStalls: a.targetStalls,
      stalls: { total: st?.total ?? 0, open, active: st?.active ?? 0 },
      employees: empBy.get(String(a._id)) ?? 0,
      interactionsToday: rec?.total ?? 0,
      ordersToday: rec?.ordered ?? 0,
      conversionRate: rec?.total ? Math.round((rec.ordered / rec.total) * 1000) / 10 : 0,
      complete: open >= a.targetStalls,
      status: a.status,
      notes: a.notes,
      updatedAt: a.updatedAt,
    };
  });

  const [allAreas, totalStalls, activeStalls, totalEmployees] = await Promise.all([
    StallArea.find().select('status').lean(),
    ContainerStall.countDocuments(OPEN_STALL),
    ContainerStall.countDocuments({ status: 'active' }),
    StallEmployee.countDocuments({ status: { $in: ['active', 'on_leave'] } }),
  ]);
  return {
    rows,
    kpis: {
      areas: allAreas.length,
      underReview: allAreas.filter((a) => a.status === 'under_review').length,
      stalls: totalStalls,
      activeStalls,
      employees: totalEmployees,
      complete: rows.filter((r) => r.complete).length,
    },
  };
}

async function loadArea(id: string) {
  const area = await StallArea.findById(id);
  if (!area) throw AppError.notFound('Area', id);
  return area;
}

async function assertAreaNameFree(name: string, exceptId?: string) {
  const clash = await StallArea.findOne({ name: exactName(name) }).select('_id code').lean();
  if (clash && String(clash._id) !== exceptId) throw AppError.conflict(`${clash.code} is already called "${name.trim()}"`, 'DUPLICATE_NAME');
}

async function freeDarkStore(darkStoreId: string, exceptAreaId?: string) {
  const store = await DarkStore.findById(darkStoreId).select('name code address isActive').lean();
  if (!store || !store.isActive) throw AppError.badRequest('Choose an active dark store');
  const owner = await StallArea.findOne({ darkStoreId: oid(darkStoreId) }).select('_id code name').lean();
  if (owner && String(owner._id) !== exceptAreaId) {
    throw AppError.conflict(`${store.code} is already the main dark store of ${owner.code} ${owner.name}`, 'STORE_MAPPED');
  }
  return store;
}

export async function createArea(input: In<typeof createAreaSchema>, by: Actor) {
  await assertAreaNameFree(input.name);
  const store = await freeDarkStore(input.darkStoreId);
  const area = await StallArea.create({
    code: await nextCode('area'),
    name: input.name,
    darkStoreId: store._id,
    darkStoreCode: store.code,
    darkStoreName: store.name,
    city: store.address?.city ?? '',
    targetStalls: input.targetStalls,
    notes: input.notes ?? '',
  });
  await audit(by, 'area_create', 'StallArea', String(area._id), { code: area.code, name: area.name, darkStore: store.code, targetStalls: area.targetStalls });
  return area;
}

export async function updateArea(id: string, input: In<typeof updateAreaSchema>, by: Actor) {
  const area = await loadArea(id);
  assertFresh(area, input.updatedAt);
  const before = area.toObject() as unknown as Record<string, unknown>;
  const stallFilter = { darkStoreId: area.darkStoreId, ...OPEN_STALL };
  const openStalls = await ContainerStall.countDocuments(stallFilter);

  if (input.name && input.name !== area.name) await assertAreaNameFree(input.name, id);
  if (input.darkStoreId && input.darkStoreId !== String(area.darkStoreId)) {
    const anyStalls = await ContainerStall.countDocuments({ darkStoreId: area.darkStoreId });
    if (anyStalls) throw AppError.conflict(`Move or remove the ${anyStalls} stall(s) under ${area.darkStoreCode} before changing the main dark store`, 'AREA_HAS_STALLS');
    const store = await freeDarkStore(input.darkStoreId, id);
    Object.assign(area, { darkStoreId: store._id, darkStoreCode: store.code, darkStoreName: store.name, city: store.address?.city ?? '' });
  }
  if (input.targetStalls !== undefined && input.targetStalls < openStalls) {
    throw AppError.badRequest(`Target can't be below the ${openStalls} stall(s) already in this area`);
  }
  if (input.status === 'inactive' && openStalls) {
    throw AppError.conflict(`Deactivate the ${openStalls} open stall(s) in this area first`, 'AREA_HAS_STALLS');
  }
  if (input.name) area.name = input.name;
  if (input.targetStalls !== undefined) area.targetStalls = input.targetStalls;
  if (input.status) area.status = input.status;
  if (input.notes !== undefined) area.notes = input.notes;

  const changes = diff(before, area.toObject() as unknown as Record<string, unknown>, ['name', 'darkStoreCode', 'targetStalls', 'status', 'notes']);
  if (!changes.length) throw AppError.badRequest('Nothing changed');
  await area.save();
  if (changes.some((c) => c.field === 'name')) await ContainerStall.updateMany({ darkStoreId: area.darkStoreId }, { $set: { areaName: area.name } });
  await audit(by, 'area_update', 'StallArea', id, { code: area.code, changes });
  return area;
}

export async function deleteArea(id: string, by: Actor) {
  const area = await loadArea(id);
  const [stalls, staff] = await Promise.all([
    ContainerStall.countDocuments({ darkStoreId: area.darkStoreId }),
    StallEmployee.countDocuments({ areaId: area._id, status: { $ne: 'exited' } }),
  ]);
  if (stalls || staff) throw AppError.conflict(`${area.code} still has ${stalls} stall(s) and ${staff} employee(s)`, 'AREA_IN_USE');
  await area.deleteOne();
  await audit(by, 'area_delete', 'StallArea', id, { code: area.code, name: area.name }, 'warning');
}

// ═══ Stalls ══════════════════════════════════════════════════════════════════

async function stallCode(store: { code: string }): Promise<string> {
  const prefix = `STALL-${String(store.code).toUpperCase()}-`;
  const taken = new Set((await ContainerStall.find({ code: new RegExp(`^${escape(prefix)}`) }).select('code').lean()).map((r) => r.code));
  let n = taken.size + 1;
  while (taken.has(`${prefix}${String(n).padStart(2, '0')}`)) n += 1;
  return `${prefix}${String(n).padStart(2, '0')}`;
}

export async function listStalls(query: { q?: string; status?: string; areaId?: string }) {
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.areaId) {
    const area = await StallArea.findById(query.areaId).select('darkStoreId').lean();
    filter.darkStoreId = area?.darkStoreId ?? null;
  }
  if (query.q) filter.$or = [{ name: new RegExp(escape(query.q), 'i') }, { code: new RegExp(escape(query.q), 'i') }, { address: new RegExp(escape(query.q), 'i') }];
  const stalls = await ContainerStall.find(filter).sort({ code: 1 }).lean<IContainerStall[]>();
  const today = startOfTodayIst();
  const [areas, employees, records] = await Promise.all([
    areaByStore(),
    StallEmployee.find({ _id: { $in: stalls.map((s) => s.employeeId).filter(Boolean) } }).select('code name status').lean(),
    StallCustomerRecord.aggregate<{ _id: Types.ObjectId; today: number; downloads: number; orders: number }>([
      { $match: { stallId: { $in: stalls.map((s) => s._id) } } },
      {
        $group: {
          _id: '$stallId',
          today: { $sum: { $cond: [{ $gte: ['$createdAt', today] }, 1, 0] } },
          downloads: { $sum: { $cond: ['$appDownloaded', 1, 0] } },
          orders: { $sum: { $cond: ['$orderPlaced', 1, 0] } },
        },
      },
    ]),
  ]);
  const empBy = new Map(employees.map((e) => [String(e._id), e]));
  const recBy = new Map(records.map((r) => [String(r._id), r]));
  const rows = stalls.map((s) => {
    const area = areas.get(String(s.darkStoreId));
    const emp = s.employeeId ? empBy.get(String(s.employeeId)) : undefined;
    const rec = recBy.get(String(s._id));
    return {
      id: String(s._id),
      code: s.code,
      name: s.name,
      area: area ? { id: String(area._id), code: area.code, name: area.name } : null,
      darkStore: s.darkStoreCode,
      address: s.address,
      openTime: s.openTime ?? '10:00',
      closeTime: s.closeTime ?? '19:00',
      hours: hours(s),
      days: s.days ?? 'all_days',
      employee: emp ? { id: String(emp._id), code: emp.code, name: emp.name } : null,
      visitorsToday: rec?.today ?? 0,
      downloads: rec?.downloads ?? 0,
      firstOrders: rec?.orders ?? 0,
      status: s.status,
      statusLabel: STATUS_LABEL[s.status] ?? s.status,
      statusReason: s.statusReason ?? '',
      closedUntil: s.closedUntil ?? null,
      updatedAt: s.updatedAt,
    };
  });
  const all = await ContainerStall.find().select('status employeeId').lean();
  return {
    rows,
    kpis: {
      stalls: all.filter((s) => s.status !== 'inactive').length,
      active: all.filter((s) => s.status === 'active').length,
      settingUp: all.filter((s) => s.status === 'planned' || s.status === 'setup_pending').length,
      closed: all.filter((s) => s.status === 'temporarily_closed' || s.status === 'maintenance').length,
      unstaffed: all.filter((s) => s.status === 'active' && !s.employeeId).length,
      inactive: all.filter((s) => s.status === 'inactive').length,
    },
  };
}

async function loadStall(id: string) {
  const stall = await ContainerStall.findById(id);
  if (!stall) throw AppError.notFound('Container stall', id);
  return stall;
}

async function areaOfStall(stall: Pick<IContainerStall, 'darkStoreId'>) {
  return StallArea.findOne({ darkStoreId: stall.darkStoreId });
}

async function assertStallNameFree(darkStoreId: Types.ObjectId, name: string, exceptId?: string) {
  const clash = await ContainerStall.findOne({ darkStoreId, name: exactName(name), ...OPEN_STALL }).select('_id code').lean();
  if (clash && String(clash._id) !== exceptId) throw AppError.conflict(`${clash.code} in this area is already called "${name.trim()}"`, 'DUPLICATE_NAME');
}

export async function createStall(input: In<typeof createStallSchema>, by: Actor) {
  const area = await loadArea(input.areaId);
  if (area.status === 'inactive') throw AppError.conflict(`${area.code} is inactive — reactivate it before adding stalls`, 'AREA_INACTIVE');
  const store = await DarkStore.findById(area.darkStoreId).select('name code isActive').lean();
  if (!store?.isActive) throw AppError.conflict(`${area.darkStoreCode} is not an active dark store`, 'STORE_INACTIVE');
  const open = await ContainerStall.countDocuments({ darkStoreId: area.darkStoreId, ...OPEN_STALL });
  const cap = Math.min(area.targetStalls, STALLS_PER_DARKSTORE);
  if (open >= cap) {
    throw AppError.conflict(`${area.code} already has all ${cap} container stores. A dark store holds ${STALLS_PER_DARKSTORE}.`, 'AREA_FULL');
  }
  await assertStallNameFree(area.darkStoreId, input.name);
  const stall = await ContainerStall.create({
    code: await stallCode(store),
    name: input.name,
    address: input.address,
    status: input.status,
    darkStoreId: area.darkStoreId,
    darkStoreCode: area.darkStoreCode,
    darkStoreName: area.darkStoreName,
    areaName: area.name,
    openTime: input.openTime,
    closeTime: input.closeTime,
    days: input.days,
  });
  await audit(by, 'stall_create', 'ContainerStall', String(stall._id), { code: stall.code, name: stall.name, area: area.code, status: stall.status });
  return stall;
}

export async function updateStall(id: string, input: In<typeof updateStallSchema>, by: Actor) {
  const stall = await loadStall(id);
  assertFresh(stall, input.updatedAt);
  if (stall.status === 'inactive') throw AppError.conflict(`${stall.code} is deactivated — reactivate it before editing`, 'STALL_INACTIVE');
  const before = stall.toObject() as unknown as Record<string, unknown>;
  if (input.name && input.name !== stall.name) await assertStallNameFree(stall.darkStoreId, input.name, id);
  const open = input.openTime ?? stall.openTime ?? '10:00';
  const close = input.closeTime ?? stall.closeTime ?? '19:00';
  if (open >= close) throw AppError.badRequest('Closing time must be after opening time');
  for (const k of ['name', 'address', 'openTime', 'closeTime', 'days'] as const) {
    if (input[k] !== undefined) stall.set(k, input[k]);
  }
  const changes = diff(before, stall.toObject() as unknown as Record<string, unknown>, ['name', 'address', 'openTime', 'closeTime', 'days']);
  if (!changes.length) throw AppError.badRequest('Nothing changed');
  await stall.save();
  await audit(by, 'stall_update', 'ContainerStall', id, { code: stall.code, changes });
  return stall;
}

export async function setStallStatus(id: string, input: In<typeof stallStatusSchema>, by: Actor) {
  const stall = await loadStall(id);
  if (stall.status === input.status) throw AppError.conflict(`${stall.code} is already ${STATUS_LABEL[input.status].toLowerCase()}`, 'NO_CHANGE');
  if (input.status === 'temporarily_closed') {
    if (!input.until) throw AppError.badRequest('Give the reopening date');
    if (input.until < todayIst()) throw AppError.badRequest('Reopening date must be today or later');
  }
  if (stall.status === 'inactive') {
    const area = await areaOfStall(stall);
    if (!area || area.status === 'inactive') throw AppError.conflict('Reactivate the stall\'s area first', 'AREA_INACTIVE');
    const open = await ContainerStall.countDocuments({ darkStoreId: stall.darkStoreId, ...OPEN_STALL });
    const cap = Math.min(area.targetStalls, STALLS_PER_DARKSTORE);
    if (open >= cap) throw AppError.conflict(`${area.code} already has all ${cap} container stores.`, 'AREA_FULL');
  }
  const from = stall.status;
  stall.status = input.status;
  stall.statusReason = input.reason;
  stall.closedUntil = input.status === 'temporarily_closed' ? input.until ?? null : null;
  if (from === 'inactive') {
    stall.deactivatedAt = null;
    stall.deactivatedBy = '';
  }
  await stall.save();
  await audit(by, 'stall_status', 'ContainerStall', id, { code: stall.code, changes: [{ field: 'status', from, to: input.status }], reason: input.reason, until: stall.closedUntil });
  return stall;
}

export async function deactivateStall(id: string, input: In<typeof deactivateStallSchema>, by: Actor) {
  const stall = await loadStall(id);
  if (stall.status === 'inactive') throw AppError.conflict(`${stall.code} is already deactivated`, 'NO_CHANGE');
  const employee = stall.employeeId ? await StallEmployee.findById(stall.employeeId) : null;
  let target: IContainerStall | null = null;
  if (employee && input.staffAction === 'reassign') {
    target = await ContainerStall.findById(input.targetStallId);
    if (!target || target.status === 'inactive') throw AppError.badRequest('Choose an open stall to move the employee to');
    if (String(target._id) === id) throw AppError.badRequest('Choose a different stall');
    if (target.employeeId) throw AppError.conflict(`${target.code} already has an employee`, 'STALL_STAFFED');
  }

  const from = stall.status;
  const updated = await ContainerStall.findOneAndUpdate(
    { _id: stall._id, status: { $ne: 'inactive' } },
    { $set: { status: 'inactive', employeeId: null, statusReason: input.reason, closedUntil: null, deactivatedAt: new Date(), deactivatedBy: by.name } },
    { new: true },
  );
  if (!updated) throw AppError.conflict(`${stall.code} was deactivated just now`, 'NO_CHANGE');

  let staffOutcome: string | null = null;
  if (employee) {
    if (target) {
      await ContainerStall.updateOne({ _id: target._id, employeeId: null }, { $set: { employeeId: employee._id } });
      const targetArea = await areaOfStall(target);
      employee.set({ stallId: target._id, assignedAt: new Date(), status: 'active', ...(targetArea ? { areaId: targetArea._id } : {}) });
      staffOutcome = `moved to ${target.code}`;
      notify(employee.email, `You now work at ${target.name}`, `Hi ${employee.name},\n\n${stall.name} (${stall.code}) has been closed. From today you work at ${target.name} (${target.code}), ${target.address}. Hours: ${hours(target)}.`);
    } else {
      employee.set({ stallId: null, assignedAt: null, status: input.staffAction === 'exit' ? 'exited' : 'unassigned' });
      staffOutcome = input.staffAction === 'exit' ? 'exited' : 'moved to the unassigned pool';
      notify(employee.email, `${stall.name} has closed`, `Hi ${employee.name},\n\n${stall.name} (${stall.code}) has been closed. ${input.staffAction === 'exit' ? 'Your assignment has ended.' : 'Your area manager will assign you to another stall shortly.'}`);
    }
    await employee.save();
  }
  await audit(by, 'stall_deactivate', 'ContainerStall', id, {
    code: stall.code,
    changes: [{ field: 'status', from, to: 'inactive' }],
    reason: input.reason,
    note: input.note,
    employee: employee ? { code: employee.code, outcome: staffOutcome } : null,
  }, 'warning');
  return { stall: updated, employeeOutcome: staffOutcome };
}

/** Stalls an employee can be placed at: open and either empty or already theirs. */
export async function stallOptions(employeeId?: string) {
  const stalls = await ContainerStall.find(OPEN_STALL).sort({ code: 1 }).select('code name darkStoreId employeeId status').lean<IContainerStall[]>();
  const [areas, staff] = await Promise.all([
    areaByStore(),
    StallEmployee.find({ _id: { $in: stalls.map((s) => s.employeeId).filter(Boolean) } }).select('name').lean(),
  ]);
  const staffBy = new Map(staff.map((e) => [String(e._id), e.name]));
  return stalls.map((s) => {
    const area = areas.get(String(s.darkStoreId));
    const holder = s.employeeId ? String(s.employeeId) : null;
    return {
      id: String(s._id),
      code: s.code,
      name: s.name,
      status: s.status,
      areaId: area ? String(area._id) : null,
      areaName: area?.name ?? null,
      employeeName: holder ? staffBy.get(holder) ?? null : null,
      available: !holder || holder === employeeId,
    };
  });
}

// ═══ Employees ═══════════════════════════════════════════════════════════════

export async function listEmployees(query: { q?: string; status?: string; areaId?: string }) {
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.areaId) filter.areaId = oid(query.areaId);
  if (query.q) filter.$or = [{ name: new RegExp(escape(query.q), 'i') }, { code: new RegExp(escape(query.q), 'i') }, { phone: new RegExp(escape(query.q)) }];
  const employees = await StallEmployee.find(filter).sort({ code: 1 }).lean<IStallEmployee[]>();
  const [areas, stalls, records] = await Promise.all([
    StallArea.find({ _id: { $in: employees.map((e) => e.areaId) } }).select('code name').lean(),
    ContainerStall.find({ _id: { $in: employees.map((e) => e.stallId).filter(Boolean) } }).select('code name status').lean(),
    StallCustomerRecord.aggregate<{ _id: Types.ObjectId; total: number; orders: number }>([
      { $match: { stallId: { $in: employees.map((e) => e.stallId).filter(Boolean) } } },
      { $group: { _id: '$stallId', total: { $sum: 1 }, orders: { $sum: { $cond: ['$orderPlaced', 1, 0] } } } },
    ]),
  ]);
  const areaBy = new Map(areas.map((a) => [String(a._id), a]));
  const stallBy = new Map(stalls.map((s) => [String(s._id), s]));
  const recBy = new Map(records.map((r) => [String(r._id), r]));
  const rows = employees.map((e) => {
    const area = areaBy.get(String(e.areaId));
    const stall = e.stallId ? stallBy.get(String(e.stallId)) : undefined;
    const rec = e.stallId ? recBy.get(String(e.stallId)) : undefined;
    return {
      id: String(e._id),
      code: e.code,
      name: e.name,
      phone: e.phone,
      email: e.email,
      area: area ? { id: String(area._id), code: area.code, name: area.name } : null,
      stall: stall ? { id: String(stall._id), code: stall.code, name: stall.name } : null,
      stallCustomers: rec?.total ?? 0,
      stallOrders: rec?.orders ?? 0,
      fixedSalary: e.fixedSalary,
      joinedOn: e.joinedOn,
      status: e.status,
      assignedAt: e.assignedAt,
      updatedAt: e.updatedAt,
    };
  });
  const all = await StallEmployee.find({ status: { $ne: 'exited' } }).select('status fixedSalary').lean();
  return {
    rows,
    kpis: {
      employees: all.length,
      active: all.filter((e) => e.status === 'active').length,
      unassigned: all.filter((e) => e.status === 'unassigned').length,
      onLeave: all.filter((e) => e.status === 'on_leave').length,
      suspended: all.filter((e) => e.status === 'suspended').length,
      monthlyPayroll: all.reduce((sum, e) => sum + (e.fixedSalary ?? 0), 0),
    },
  };
}

async function loadEmployee(id: string) {
  const employee = await StallEmployee.findById(id);
  if (!employee) throw AppError.notFound('Stall employee', id);
  return employee;
}

async function assertPhoneFree(phone: string, exceptId?: string) {
  const clash = await StallEmployee.findOne({ phone }).select('_id code name').lean();
  if (clash && String(clash._id) !== exceptId) throw AppError.conflict(`${phone} is already registered to ${clash.code} ${clash.name}`, 'DUPLICATE_PHONE');
}

/** Places the employee at the stall atomically (one employee per stall, one stall per employee). */
async function placeAt(employee: mongoose.HydratedDocument<IStallEmployee>, stallId: string, by: Actor, note?: string) {
  if (employee.status === 'suspended' || employee.status === 'exited') {
    throw AppError.conflict(`${employee.name} is ${employee.status} and can't be assigned`, 'EMPLOYEE_UNAVAILABLE');
  }
  const stall = await loadStall(stallId);
  if (stall.status === 'inactive') throw AppError.conflict(`${stall.code} is deactivated and can't take staff`, 'STALL_INACTIVE');
  if (String(employee.stallId) === String(stall._id)) throw AppError.conflict(`${employee.name} already works at ${stall.code}`, 'NO_CHANGE');
  const area = await areaOfStall(stall);
  if (!area) throw AppError.conflict(`${stall.code} isn't mapped to an area yet`, 'STALL_UNMAPPED');

  const claimed = await ContainerStall.findOneAndUpdate(
    { _id: stall._id, status: { $ne: 'inactive' }, $or: [{ employeeId: null }, { employeeId: { $exists: false } }] },
    { $set: { employeeId: employee._id } },
    { new: true },
  );
  if (!claimed) {
    const holder = stall.employeeId ? await StallEmployee.findById(stall.employeeId).select('name code').lean() : null;
    throw AppError.conflict(`${stall.code} already has ${holder ? `${holder.code} ${holder.name}` : 'an employee'}`, 'STALL_STAFFED');
  }
  const previousStallId = employee.stallId;
  const previousAreaId = employee.areaId;
  if (previousStallId) await ContainerStall.updateOne({ _id: previousStallId, employeeId: employee._id }, { $set: { employeeId: null } });
  const prevStall = previousStallId ? await ContainerStall.findById(previousStallId).select('code').lean() : null;
  employee.set({ stallId: stall._id, areaId: area._id, assignedAt: new Date(), status: employee.status === 'on_leave' ? 'on_leave' : 'active' });
  await employee.save();

  notify(
    employee.email,
    `You're assigned to ${stall.name}`,
    `Hi ${employee.name},\n\nYou have been assigned to container stall ${stall.name} (${stall.code}) in ${area.name}.\nLocation: ${stall.address}\nHours: ${hours(stall)}\n\nAssigned by ${by.name}.${note ? `\nNote: ${note}` : ''}`,
  );
  notify(
    await managerEmail(stall),
    `${employee.name} joins ${stall.name}`,
    `${employee.name} (${employee.code}, ${employee.phone}) has been assigned to your stall ${stall.name} (${stall.code}) by ${by.name}.`,
  );
  return {
    stall: claimed,
    changes: [
      { field: 'stall', from: prevStall?.code ?? null, to: stall.code },
      ...(String(previousAreaId) !== String(area._id) ? [{ field: 'area', from: String(previousAreaId), to: area.code }] : []),
    ],
  };
}

export async function createEmployee(input: In<typeof createEmployeeSchema>, by: Actor) {
  await assertPhoneFree(input.phone);
  const area = await loadArea(input.areaId);
  if (area.status === 'inactive') throw AppError.conflict(`${area.code} is inactive`, 'AREA_INACTIVE');
  if (input.joinedOn > todayIst()) {
    const days = (new Date(`${input.joinedOn}T00:00:00+05:30`).getTime() - Date.now()) / 86_400_000;
    if (days > 60) throw AppError.badRequest('Joining date can be at most 60 days ahead');
  }
  if (input.stallId) {
    const stall = await loadStall(input.stallId);
    if (stall.status === 'inactive') throw AppError.conflict(`${stall.code} is deactivated`, 'STALL_INACTIVE');
    if (stall.employeeId) throw AppError.conflict(`${stall.code} already has an employee`, 'STALL_STAFFED');
    if (String(stall.darkStoreId) !== String(area.darkStoreId)) throw AppError.badRequest(`${stall.code} is not in ${area.name}`);
  }
  const employee = await StallEmployee.create({
    code: await nextCode('employee'),
    name: input.name,
    phone: input.phone,
    email: input.email ?? '',
    areaId: area._id,
    fixedSalary: input.fixedSalary,
    joinedOn: input.joinedOn,
    status: 'unassigned',
  });
  let placed: Awaited<ReturnType<typeof placeAt>> | null = null;
  if (input.stallId) {
    try {
      placed = await placeAt(employee, input.stallId, by);
    } catch (err) {
      await employee.deleteOne();
      throw err;
    }
  }
  await audit(by, 'employee_create', 'StallEmployee', String(employee._id), {
    code: employee.code,
    name: employee.name,
    area: area.code,
    fixedSalary: employee.fixedSalary,
    stall: placed?.stall.code ?? null,
  });
  return employee;
}

export async function updateEmployee(id: string, input: In<typeof updateEmployeeSchema>, by: Actor) {
  const employee = await loadEmployee(id);
  assertFresh(employee, input.updatedAt);
  if (employee.status === 'exited') throw AppError.conflict(`${employee.name} has exited — records of exited employees are read-only`, 'EMPLOYEE_EXITED');
  const before = employee.toObject() as unknown as Record<string, unknown>;
  if (input.phone && input.phone !== employee.phone) await assertPhoneFree(input.phone, id);
  if (input.areaId && input.areaId !== String(employee.areaId)) {
    if (employee.stallId) throw AppError.conflict('Unassign the employee from their stall (or assign a stall in the new area) before changing area', 'EMPLOYEE_PLACED');
    const area = await loadArea(input.areaId);
    if (area.status === 'inactive') throw AppError.conflict(`${area.code} is inactive`, 'AREA_INACTIVE');
    employee.areaId = area._id;
  }
  let releasedStall: string | null = null;
  if (input.status && input.status !== employee.status) {
    if (input.status === 'active' && !employee.stallId) throw AppError.badRequest('Assign a stall to make this employee active');
    if (input.status === 'on_leave' && !employee.stallId) throw AppError.badRequest('Only employees working a stall can go on leave');
    if ((input.status === 'suspended' || input.status === 'exited') && employee.stallId) {
      const stall = await ContainerStall.findOneAndUpdate({ _id: employee.stallId, employeeId: employee._id }, { $set: { employeeId: null } }, { new: true }).select('code').lean();
      releasedStall = stall?.code ?? null;
      employee.stallId = null;
      employee.assignedAt = null;
    }
    employee.status = input.status;
  }
  for (const k of ['name', 'phone', 'email', 'fixedSalary', 'joinedOn'] as const) {
    if (input[k] !== undefined) employee.set(k, input[k]);
  }
  const changes = diff(before, employee.toObject() as unknown as Record<string, unknown>, ['name', 'phone', 'email', 'areaId', 'fixedSalary', 'joinedOn', 'status']);
  if (!changes.length) throw AppError.badRequest('Nothing changed');
  await employee.save();
  await audit(by, 'employee_update', 'StallEmployee', id, { code: employee.code, changes, releasedStall }, changes.some((c) => c.field === 'fixedSalary' || c.field === 'status') ? 'warning' : undefined);
  return employee;
}

export async function assignEmployee(id: string, input: In<typeof assignEmployeeSchema>, by: Actor) {
  const employee = await loadEmployee(id);
  const { stall, changes } = await placeAt(employee, input.stallId, by, input.note);
  await audit(by, 'employee_assign', 'StallEmployee', id, { code: employee.code, changes, note: input.note ?? null });
  return { employee, stall };
}

export async function unassignEmployee(id: string, by: Actor) {
  const employee = await loadEmployee(id);
  if (!employee.stallId) throw AppError.conflict(`${employee.name} isn't assigned to a stall`, 'NO_CHANGE');
  const stall = await ContainerStall.findOneAndUpdate({ _id: employee.stallId, employeeId: employee._id }, { $set: { employeeId: null } }, { new: true }).select('code name').lean();
  employee.set({ stallId: null, assignedAt: null, status: 'unassigned' });
  await employee.save();
  notify(employee.email, 'Stall assignment ended', `Hi ${employee.name},\n\nYou are no longer assigned to ${stall?.name ?? 'your stall'}. Your area manager will reach out with your next posting.`);
  await audit(by, 'employee_unassign', 'StallEmployee', id, { code: employee.code, changes: [{ field: 'stall', from: stall?.code ?? null, to: null }] });
  return employee;
}
