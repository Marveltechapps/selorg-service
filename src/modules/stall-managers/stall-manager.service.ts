import bcrypt from 'bcryptjs';
import mongoose, { Types } from 'mongoose';
import { DarkStore } from '../store/dark-store.model';
import { AdminDirectoryUser } from '../admin/admin-directory.model';
import { DashboardLoginUser } from '../admin/admin-login.model';
import { ContainerStall, StallCustomerRecord } from './stall.model';
import { StallEmployee } from '../stall-network/stall-network.models';
import { setStallStatus, type Actor } from '../stall-network/stall-network.service';
import { AppError } from '../../utils/AppError';
import { claimPublicId } from '../../utils/publicUserId';
import { getDefaultPermissionsForRole } from '../../config/permissions';
import { recordAuditLog } from '../../services/audit.service';
import type { AssignStallsInput, CreateManagerInput, CreateStallInput, RecordInput, UpdateManagerInput } from './stall-manager.validation';

const STALL_ROLE = 'stall_manager';
const SYSTEM: Actor = { name: 'Admin' };

type StallDoc = InstanceType<typeof ContainerStall>;
type ManagerStall = { id: string; code: string; name: string; status: string; areaName: string };

interface Assignment {
  stallId: string;
  stallCode: string;
  stallName: string;
  darkStoreId: string;
  darkStoreCode: string;
  darkStoreName: string;
  areaName: string;
  phone: string;
}

function oid(id: string, label: string): Types.ObjectId {
  if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest(`Invalid ${label}`);
  return new mongoose.Types.ObjectId(id);
}

function areaNameOf(store: { name?: string; address?: { city?: string } }): string {
  const city = store.address?.city?.trim();
  const name = store.name?.trim() || 'Dark store';
  return city ? `${name} · ${city}` : name;
}

function startOfTodayIst(): Date {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  return new Date(`${day}T00:00:00+05:30`);
}

function asAssignment(raw: unknown): Assignment | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const stallId = String(m.stallId || '');
  if (!stallId) return null;
  return {
    stallId,
    stallCode: String(m.stallCode || ''),
    stallName: String(m.stallName || ''),
    darkStoreId: String(m.darkStoreId || ''),
    darkStoreCode: String(m.darkStoreCode || ''),
    darkStoreName: String(m.darkStoreName || ''),
    areaName: String(m.areaName || ''),
    phone: String(m.phone || ''),
  };
}

function formatRecord(doc: Record<string, unknown>) {
  return {
    id: String(doc._id),
    customerName: doc.customerName,
    phone: doc.phone,
    locality: doc.locality,
    appDownloaded: Boolean(doc.appDownloaded),
    orderPlaced: Boolean(doc.orderPlaced),
    notes: doc.notes || '',
    stallId: String(doc.stallId),
    stallCode: doc.stallCode,
    stallName: doc.stallName,
    darkStoreId: String(doc.darkStoreId),
    darkStoreCode: doc.darkStoreCode,
    darkStoreName: doc.darkStoreName,
    areaName: doc.areaName,
    managerName: doc.managerName,
    managerEmail: doc.managerEmail,
    recordedAt: doc.createdAt,
  };
}

async function loadAreaContext(email: string) {
  const user = await AdminDirectoryUser.findOne({ email: email.toLowerCase().trim(), role: STALL_ROLE });
  if (!user || user.status !== 'active') {
    throw AppError.forbidden('This stall manager account is inactive.');
  }
  const meta = asAssignment(user.metadata);
  const darkStoreCode = String(user.primaryStoreId || user.assignedStores?.[0] || meta?.darkStoreCode || '').trim();
  if (!darkStoreCode) {
    throw AppError.forbidden('This account is not assigned to a dark store.');
  }
  const store = await DarkStore.findOne({ code: new RegExp(`^${darkStoreCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
  const stalls = await ContainerStall.find(
    store
      ? { $or: [{ darkStoreId: store._id }, { darkStoreCode: store.code }] }
      : { darkStoreCode },
  ).sort({ name: 1 });
  const ownStall = meta?.stallId ? stalls.find((stall) => String(stall._id) === meta.stallId) ?? null : null;
  const areaName = stalls[0]?.areaName || (store ? areaNameOf(store) : darkStoreCode);
  const assigned = stalls.filter((stall) => String(stall.managerUserId ?? '') === String(user._id));
  return {
    user,
    stalls,
    recordable: assigned.length ? assigned : stalls,
    ownStall,
    darkStoreCode: store?.code || stalls[0]?.darkStoreCode || darkStoreCode,
    darkStoreName: store?.name || stalls[0]?.darkStoreName || meta?.darkStoreName || darkStoreCode,
    areaName,
  };
}

type AreaContext = Awaited<ReturnType<typeof loadAreaContext>>;

function recordScope(area: AreaContext): Record<string, unknown> {
  return { stallId: { $in: area.recordable.map((stall) => stall._id) } };
}

async function countStats(filter: Record<string, unknown>) {
  const [total, appDownloaded, orderPlaced, today] = await Promise.all([
    StallCustomerRecord.countDocuments(filter),
    StallCustomerRecord.countDocuments({ ...filter, appDownloaded: true }),
    StallCustomerRecord.countDocuments({ ...filter, orderPlaced: true }),
    StallCustomerRecord.countDocuments({ ...filter, createdAt: { $gte: startOfTodayIst() } }),
  ]);
  return { total, appDownloaded, orderPlaced, notOrdered: total - orderPlaced, today };
}

export async function listDarkStores() {
  const stores = await DarkStore.find({ isActive: true }).sort({ name: 1 }).select('name code address').lean();
  return stores.map((store) => ({
    id: String(store._id),
    code: store.code,
    name: store.name,
    city: store.address?.city || '',
    areaName: areaNameOf(store),
  }));
}

export async function listStalls() {
  const stalls = await ContainerStall.find().sort({ areaName: 1, name: 1 }).lean();
  const managerIds = stalls.map((s) => s.managerUserId).filter(Boolean);
  const managers = await AdminDirectoryUser.find({ _id: { $in: managerIds } })
    .select('name email status metadata')
    .lean();
  const byId = new Map(managers.map((m) => [String(m._id), m]));

  return stalls.map((stall) => {
    const manager = stall.managerUserId ? byId.get(String(stall.managerUserId)) : undefined;
    const meta = asAssignment(manager?.metadata);
    return {
      id: String(stall._id),
      code: stall.code,
      name: stall.name,
      address: stall.address,
      status: stall.status,
      darkStoreId: String(stall.darkStoreId),
      darkStoreCode: stall.darkStoreCode,
      darkStoreName: stall.darkStoreName,
      areaName: stall.areaName,
      manager: manager
        ? {
            id: String(manager._id),
            name: manager.name,
            email: manager.email,
            phone: meta?.phone || '',
            status: manager.status === 'active' ? 'active' : 'inactive',
          }
        : null,
    };
  });
}

export async function createStall(input: CreateStallInput) {
  const store = await DarkStore.findById(oid(input.darkStoreId, 'dark store'));
  if (!store || !store.isActive) throw AppError.badRequest('Choose an active dark store');

  const taken = new Set(
    (await ContainerStall.find({ darkStoreCode: store.code }).select('code').lean()).map((row) => row.code),
  );
  const prefix = `STALL-${String(store.code).toUpperCase()}-`;
  let sequence = taken.size + 1;
  let code = `${prefix}${String(sequence).padStart(2, '0')}`;
  while (taken.has(code)) {
    sequence += 1;
    code = `${prefix}${String(sequence).padStart(2, '0')}`;
  }
  const created = await ContainerStall.create({
    code,
    name: input.name.trim(),
    address: input.address.trim(),
    status: 'active',
    darkStoreId: store._id,
    darkStoreCode: store.code,
    darkStoreName: store.name,
    areaName: areaNameOf(store),
  });

  await recordAuditLog({
    module: 'stalls',
    action: 'stall_create',
    entityType: 'ContainerStall',
    entityId: String(created._id),
    details: { code, darkStoreCode: store.code },
  });

  return {
    id: String(created._id),
    code: created.code,
    name: created.name,
    address: created.address,
    status: created.status,
    darkStoreId: String(created.darkStoreId),
    darkStoreCode: created.darkStoreCode,
    darkStoreName: created.darkStoreName,
    areaName: created.areaName,
    manager: null,
  };
}

/** Legacy toggle: reactivation goes through the stall lifecycle rules; retiring a stall needs the Stall Directory flow. */
export async function updateStallStatus(stallId: string, status: 'active' | 'inactive', by: Actor = SYSTEM) {
  const stall = await ContainerStall.findById(oid(stallId, 'stall'));
  if (!stall) throw AppError.notFound('Container stall', stallId);
  if (status === 'inactive') {
    throw AppError.conflict(
      `Deactivate ${stall.code} from Container Stalls → Stall Directory so a reason is recorded and its employee is handled`,
      'USE_STALL_DIRECTORY',
    );
  }
  const updated = await setStallStatus(String(stall._id), { status: 'active', reason: 'Activated from Stall Managers' }, by);
  return { id: String(updated._id), status: updated.status };
}

const codes = (stalls: { code: string }[]) => stalls.map((s) => s.code).join(', ');

/** Stalls a manager may take: all exist, none retired, one dark store, none run by another active manager. */
async function loadAssignable(ids: string[], managerId?: Types.ObjectId): Promise<StallDoc[]> {
  const wanted = ids.map((id) => id.toLowerCase());
  const stalls = await ContainerStall.find({ _id: { $in: wanted.map((id) => oid(id, 'stall')) } });
  if (stalls.length !== wanted.length) throw AppError.badRequest('One or more stalls no longer exist. Reload and pick again.');
  const retired = stalls.filter((s) => s.status === 'inactive');
  if (retired.length) throw AppError.badRequest(`${codes(retired)} ${retired.length > 1 ? 'are' : 'is'} deactivated`);
  if (new Set(stalls.map((s) => String(s.darkStoreId))).size > 1) {
    throw AppError.badRequest('Pick stalls from one dark store area — a manager signs in to a single area');
  }
  const otherIds = stalls.map((s) => s.managerUserId).filter((m): m is Types.ObjectId => !!m && String(m) !== String(managerId ?? ''));
  if (otherIds.length) {
    const active = await AdminDirectoryUser.find({ _id: { $in: otherIds }, status: 'active' }).select('name').lean();
    const nameOf = new Map(active.map((m) => [String(m._id), m.name as string]));
    const clash = stalls.find((s) => s.managerUserId && nameOf.has(String(s.managerUserId)));
    if (clash) throw AppError.conflict(`${clash.code} is already run by ${nameOf.get(String(clash.managerUserId))}`, 'STALL_HAS_MANAGER');
  }
  const byId = new Map(stalls.map((s) => [String(s._id), s]));
  return wanted.map((id) => byId.get(id) as StallDoc);
}

function assignmentFor(stall: StallDoc, phone: string): Assignment {
  return {
    stallId: String(stall._id),
    stallCode: stall.code,
    stallName: stall.name,
    darkStoreId: String(stall.darkStoreId),
    darkStoreCode: stall.darkStoreCode,
    darkStoreName: stall.darkStoreName,
    areaName: stall.areaName,
    phone,
  };
}

async function stallsByManager(managerIds: Types.ObjectId[]): Promise<Map<string, ManagerStall[]>> {
  const rows = await ContainerStall.find({ managerUserId: { $in: managerIds } }).sort({ code: 1 }).select('code name status areaName managerUserId').lean();
  const out = new Map<string, ManagerStall[]>();
  for (const s of rows) {
    const key = String(s.managerUserId);
    out.set(key, [...(out.get(key) ?? []), { id: String(s._id), code: s.code, name: s.name, status: s.status, areaName: s.areaName }]);
  }
  return out;
}

function managerView(user: { _id: unknown; name: string; email: string; status?: string; metadata?: unknown; updatedAt?: Date }, stalls: ManagerStall[]) {
  const meta = asAssignment(user.metadata);
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    phone: meta?.phone || '',
    status: user.status === 'active' ? ('active' as const) : ('inactive' as const),
    stallId: meta?.stallId || '',
    stallCode: meta?.stallCode || '',
    stallName: meta?.stallName || '',
    darkStoreId: meta?.darkStoreId || '',
    darkStoreName: meta?.darkStoreName || '',
    areaName: meta?.areaName || '',
    stalls,
    updatedAt: user.updatedAt,
  };
}

export async function listManagers() {
  const users = await AdminDirectoryUser.find({ role: STALL_ROLE }).sort({ createdAt: -1 }).lean();
  const stalls = await stallsByManager(users.map((u) => u._id as Types.ObjectId));
  return users.map((user) => managerView(user, stalls.get(String(user._id)) ?? []));
}

export async function assignStalls(managerId: string, input: AssignStallsInput, by: Actor = SYSTEM) {
  const user = await AdminDirectoryUser.findOne({ _id: oid(managerId, 'manager'), role: STALL_ROLE });
  if (!user) throw AppError.notFound('Stall manager', managerId);
  const stalls = await loadAssignable(input.stallIds, user._id as Types.ObjectId);
  const current = await ContainerStall.find({ managerUserId: user._id }).select('code').lean();
  const before = current.map((s) => s.code).sort();
  const after = stalls.map((s) => s.code).sort();
  if (before.join() === after.join()) throw AppError.badRequest('Nothing changed');

  const keep = stalls.map((s) => s._id);
  await ContainerStall.updateMany({ managerUserId: user._id, _id: { $nin: keep } }, { $unset: { managerUserId: 1 } });
  await ContainerStall.updateMany({ _id: { $in: keep } }, { $set: { managerUserId: user._id } });

  const meta = asAssignment(user.metadata);
  const primary = stalls.find((s) => String(s._id) === meta?.stallId) ?? stalls[0];
  const assignment = assignmentFor(primary, meta?.phone || '');
  user.set({ metadata: assignment, location: [primary.areaName], assignedStores: [primary.darkStoreCode], primaryStoreId: primary.darkStoreCode });
  await user.save();
  await DashboardLoginUser.updateOne(
    { email: user.email },
    { $set: { metadata: assignment, assignedStores: [primary.darkStoreCode], primaryStoreId: primary.darkStoreCode, hubKey: primary.darkStoreCode } },
  );
  await recordAuditLog({
    module: 'stalls',
    action: 'manager_assign_stalls',
    entityType: 'StallManager',
    entityId: String(user._id),
    userId: by.userId,
    ipAddress: by.ip,
    userAgent: by.userAgent,
    details: {
      by: by.name,
      email: user.email,
      note: input.note ?? null,
      changes: [{ field: 'stalls', from: before, to: after }],
      added: after.filter((c) => !before.includes(c)),
      removed: before.filter((c) => !after.includes(c)),
    },
  });
  const fresh = await stallsByManager([user._id as Types.ObjectId]);
  return managerView(user.toObject(), fresh.get(String(user._id)) ?? []);
}

export async function createManager(input: CreateManagerInput, by: Actor = SYSTEM) {
  const email = input.email.toLowerCase().trim();
  const existingDir = await AdminDirectoryUser.findOne({ email });
  if (existingDir) throw AppError.conflict('A user with this email already exists', 'USER_EXISTS');
  const existingLogin = await DashboardLoginUser.findOne({ email });
  if (existingLogin) throw AppError.conflict('A login with this email already exists', 'USER_EXISTS');
  const samePhone = await AdminDirectoryUser.findOne({ role: STALL_ROLE, 'metadata.phone': input.phone }).select('name').lean();
  if (samePhone) throw AppError.conflict(`${samePhone.name} already uses this mobile number`, 'PHONE_EXISTS');

  const stalls = await loadAssignable(input.stallIds);
  const stall = stalls[0];
  const assignment = assignmentFor(stall, input.phone);

  const hashed = await bcrypt.hash(input.password, 10);
  const created = await AdminDirectoryUser.create({
    email,
    password: hashed,
    name: input.name.trim(),
    department: 'Container Stalls',
    role: STALL_ROLE,
    permissions: getDefaultPermissionsForRole(STALL_ROLE),
    status: 'active',
    emailVerified: true,
    location: [stall.areaName],
    assignedStores: [stall.darkStoreCode],
    primaryStoreId: stall.darkStoreCode,
    notes: `Stall manager for ${stall.code}`,
    metadata: assignment,
  });
  await claimPublicId(AdminDirectoryUser, created._id, 'USR');

  await DashboardLoginUser.findOneAndUpdate(
    { email },
    {
      email,
      password: hashed,
      name: created.name,
      role: STALL_ROLE,
      assignedStores: [stall.darkStoreCode],
      primaryStoreId: stall.darkStoreCode,
      hubKey: stall.darkStoreCode,
      metadata: assignment,
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );

  await ContainerStall.updateMany({ _id: { $in: stalls.map((s) => s._id) } }, { $set: { managerUserId: created._id } });

  await recordAuditLog({
    module: 'stalls',
    action: 'manager_create',
    entityType: 'StallManager',
    entityId: String(created._id),
    userId: by.userId,
    ipAddress: by.ip,
    userAgent: by.userAgent,
    details: { by: by.name, email, stalls: stalls.map((s) => s.code), darkStoreCode: stall.darkStoreCode },
  });

  const owned = stalls.map((s) => ({ id: String(s._id), code: s.code, name: s.name, status: s.status, areaName: s.areaName }));
  return {
    manager: managerView(created.toObject(), owned),
    credentials: { email, password: input.password },
  };
}

export async function deleteManager(managerId: string, by: Actor = SYSTEM) {
  const user = await AdminDirectoryUser.findOne({ _id: oid(managerId, 'manager'), role: STALL_ROLE });
  if (!user) throw AppError.notFound('Stall manager', managerId);
  const owned = await ContainerStall.find({ managerUserId: user._id }).select('code').lean();
  await ContainerStall.updateMany({ managerUserId: user._id }, { $unset: { managerUserId: 1 } });
  await DashboardLoginUser.deleteOne({ email: user.email });
  await user.deleteOne();
  await recordAuditLog({
    module: 'stalls',
    action: 'manager_delete',
    entityType: 'StallManager',
    entityId: managerId,
    userId: by.userId,
    ipAddress: by.ip,
    severity: 'warning',
    details: { by: by.name, email: user.email, releasedStalls: owned.map((s) => s.code) },
  });
  return { id: managerId };
}

export async function deleteStall(stallId: string) {
  const stall = await ContainerStall.findById(oid(stallId, 'stall'));
  if (!stall) throw AppError.notFound('Container stall', stallId);
  const records = await StallCustomerRecord.countDocuments({ stallId: stall._id });
  if (records || stall.employeeId) {
    throw AppError.conflict(
      `${stall.code} has ${records ? `${records} customer record(s)` : 'an employee'} — deactivate it from Stall Directory instead so its history and earnings stay intact`,
      'STALL_IN_USE',
    );
  }
  if (stall.managerUserId) {
    const manager = await AdminDirectoryUser.findById(stall.managerUserId);
    const meta = asAssignment(manager?.metadata);
    if (manager && meta?.stallId === String(stall._id)) {
      manager.metadata = {
        ...meta,
        stallId: '',
        stallCode: '',
        stallName: '',
      };
      await manager.save();
      await DashboardLoginUser.updateOne({ email: manager.email }, { $set: { metadata: manager.metadata } });
    }
  }
  await stall.deleteOne();
  await recordAuditLog({
    module: 'stalls',
    action: 'stall_delete',
    entityType: 'ContainerStall',
    entityId: stallId,
    details: { stallCode: stall.code },
  });
  return { id: stallId };
}

export async function updateManager(managerId: string, input: UpdateManagerInput, by: Actor = SYSTEM) {
  const user = await AdminDirectoryUser.findOne({ _id: oid(managerId, 'manager'), role: STALL_ROLE });
  if (!user) throw AppError.notFound('Stall manager', managerId);

  const fromStatus = user.status === 'active' ? 'active' : 'inactive';
  if (input.status && input.status === fromStatus && !input.password) {
    throw AppError.conflict(`${user.name} is already ${fromStatus}`, 'NO_CHANGE');
  }

  let issuedPassword: string | undefined;
  if (input.password) {
    const hashed = await bcrypt.hash(input.password, 10);
    user.password = hashed;
    await DashboardLoginUser.updateOne({ email: user.email }, { $set: { password: hashed } });
    issuedPassword = input.password;
  }

  if (input.status) {
    if (input.status === 'active') {
      const meta = asAssignment(user.metadata);
      if (meta?.stallId) {
        const stall = await ContainerStall.findById(meta.stallId);
        if (stall?.managerUserId && String(stall.managerUserId) !== String(user._id)) {
          const other = await AdminDirectoryUser.findById(stall.managerUserId).select('status name');
          if (other && other.status === 'active') {
            throw AppError.conflict(`${other.name} is already the active manager of this stall`, 'STALL_HAS_MANAGER');
          }
        }
        if (stall) {
          stall.managerUserId = user._id;
          await stall.save();
        }
      }
    }
    user.status = input.status === 'active' ? 'active' : 'inactive';
  }

  await user.save();
  await recordAuditLog({
    module: 'stalls',
    action: 'manager_update',
    entityType: 'StallManager',
    entityId: String(user._id),
    userId: by.userId,
    ipAddress: by.ip,
    details: {
      by: by.name,
      ...(input.status ? { changes: [{ field: 'status', from: fromStatus, to: user.status }] } : {}),
      passwordReset: Boolean(issuedPassword),
    },
  });

  const owned = await stallsByManager([user._id as Types.ObjectId]);
  return {
    manager: managerView(user.toObject(), owned.get(String(user._id)) ?? []),
    credentials: issuedPassword ? { email: user.email, password: issuedPassword } : undefined,
  };
}

export async function listRecords(filter: { darkStoreId?: string; stallId?: string }) {
  const match: Record<string, unknown> = {};
  if (filter.darkStoreId) match.darkStoreId = oid(filter.darkStoreId, 'dark store');
  if (filter.stallId) match.stallId = oid(filter.stallId, 'stall');

  const [rows, grouped] = await Promise.all([
    StallCustomerRecord.find(match).sort({ createdAt: -1 }).limit(500).lean(),
    StallCustomerRecord.aggregate<{
      _id: Types.ObjectId;
      stallName: string;
      stallCode: string;
      darkStoreName: string;
      areaName: string;
      total: number;
      appDownloaded: number;
      orderPlaced: number;
    }>([
      { $match: match },
      {
        $group: {
          _id: '$stallId',
          stallName: { $first: '$stallName' },
          stallCode: { $first: '$stallCode' },
          darkStoreName: { $first: '$darkStoreName' },
          areaName: { $first: '$areaName' },
          total: { $sum: 1 },
          appDownloaded: { $sum: { $cond: ['$appDownloaded', 1, 0] } },
          orderPlaced: { $sum: { $cond: ['$orderPlaced', 1, 0] } },
        },
      },
      { $sort: { areaName: 1, stallName: 1 } },
    ]),
  ]);

  const summary = grouped.reduce(
    (acc, row) => {
      acc.total += row.total;
      acc.appDownloaded += row.appDownloaded;
      acc.orderPlaced += row.orderPlaced;
      return acc;
    },
    { total: 0, appDownloaded: 0, orderPlaced: 0 },
  );

  return {
    summary,
    byStall: grouped.map((row) => ({
      stallId: String(row._id),
      stallName: row.stallName,
      stallCode: row.stallCode,
      darkStoreName: row.darkStoreName,
      areaName: row.areaName,
      total: row.total,
      appDownloaded: row.appDownloaded,
      orderPlaced: row.orderPlaced,
    })),
    records: rows.map((row) => formatRecord(row as unknown as Record<string, unknown>)),
  };
}

export async function deleteRecordAsAdmin(recordId: string) {
  const removed = await StallCustomerRecord.findByIdAndDelete(oid(recordId, 'record'));
  if (!removed) throw AppError.notFound('Customer record', recordId);
  await recordAuditLog({
    module: 'stalls',
    action: 'record_delete',
    entityType: 'StallCustomerRecord',
    entityId: String(removed._id),
    details: { stallCode: removed.stallCode, phone: removed.phone },
  });
  return { id: String(removed._id) };
}

export async function getMyDashboard(email: string) {
  const area = await loadAreaContext(email);
  const scopeFilter = recordScope(area);
  const mineFilter = { ...scopeFilter, managerUserId: area.user._id };
  const [stats, myStats, grouped] = await Promise.all([
    countStats(scopeFilter),
    countStats(mineFilter),
    StallCustomerRecord.aggregate([
      { $match: scopeFilter },
      {
        $group: {
          _id: '$stallId',
          stallName: { $first: '$stallName' },
          stallCode: { $first: '$stallCode' },
          total: { $sum: 1 },
          appDownloaded: { $sum: { $cond: ['$appDownloaded', 1, 0] } },
          orderPlaced: { $sum: { $cond: ['$orderPlaced', 1, 0] } },
        },
      },
    ]),
  ]);
  const counts = new Map(grouped.map((row) => [String(row._id), row]));
  const meta = asAssignment(area.user.metadata);
  return {
    manager: { name: area.user.name, email: area.user.email, phone: meta?.phone || '' },
    area: {
      darkStoreCode: area.darkStoreCode,
      darkStoreName: area.darkStoreName,
      areaName: area.areaName,
    },
    stall: area.ownStall
      ? {
          id: String(area.ownStall._id),
          code: area.ownStall.code,
          name: area.ownStall.name,
          address: area.ownStall.address,
          status: area.ownStall.status,
          areaName: area.ownStall.areaName,
          darkStoreName: area.ownStall.darkStoreName,
          darkStoreCode: area.ownStall.darkStoreCode,
        }
      : null,
    stalls: area.recordable.map((stall) => {
      const row = counts.get(String(stall._id));
      return {
        id: String(stall._id),
        code: stall.code,
        name: stall.name,
        status: stall.status,
        canRecord: true,
        total: row?.total ?? 0,
        appDownloaded: row?.appDownloaded ?? 0,
        orderPlaced: row?.orderPlaced ?? 0,
      };
    }),
    stats,
    myStats,
  };
}

export async function listMyRecords(email: string) {
  const area = await loadAreaContext(email);
  const rows = await StallCustomerRecord.find(recordScope(area))
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();
  return rows.map((row) => formatRecord(row as unknown as Record<string, unknown>));
}

async function assertPhoneFree(stallId: Types.ObjectId, phone: string, exceptId?: string) {
  const existing = await StallCustomerRecord.findOne({ stallId, phone }).select('_id');
  if (existing && String(existing._id) !== exceptId) {
    throw AppError.conflict('This mobile number is already in your stall records. Update that row instead.', 'PHONE_EXISTS');
  }
}

export async function createMyRecord(email: string, input: RecordInput) {
  const area = await loadAreaContext(email);
  const requested = input.stallId || (area.ownStall ? String(area.ownStall._id) : '');
  if (input.stallId && area.stalls.some((item) => String(item._id) === input.stallId) && !area.recordable.some((item) => String(item._id) === input.stallId)) {
    throw AppError.forbidden('You are not assigned to this stall. Ask an admin to assign it to you.');
  }
  const pool = area.recordable;
  const stall = pool.find((item) => String(item._id) === requested) || (pool.length === 1 ? pool[0] : undefined);
  if (!stall) throw AppError.badRequest('Choose one of your assigned stalls.');
  if (stall.status !== 'active') throw AppError.badRequest('This container stall is inactive. Ask a Super Admin to activate it.');
  await assertPhoneFree(stall._id, input.phone);
  const employee = stall.employeeId
    ? await StallEmployee.findById(stall.employeeId).select('name').lean()
    : null;

  const created = await StallCustomerRecord.create({
    employeeId: employee ? stall.employeeId : null,
    employeeName: employee?.name ?? '',
    recordedBy: area.user.name,
    registered: input.orderPlaced,
    stallId: stall._id,
    stallCode: stall.code,
    stallName: stall.name,
    darkStoreId: stall.darkStoreId,
    darkStoreCode: stall.darkStoreCode,
    darkStoreName: stall.darkStoreName,
    areaName: stall.areaName,
    managerUserId: area.user._id,
    managerName: area.user.name,
    managerEmail: area.user.email,
    customerName: input.customerName.trim(),
    phone: input.phone,
    locality: input.locality.trim(),
    appDownloaded: input.appDownloaded,
    orderPlaced: input.orderPlaced,
    notes: input.notes?.trim() || '',
  });

  return formatRecord(created.toObject() as unknown as Record<string, unknown>);
}

export async function updateMyRecord(email: string, recordId: string, input: RecordInput) {
  const area = await loadAreaContext(email);
  const record = await StallCustomerRecord.findOne({
    ...recordScope(area),
    _id: oid(recordId, 'record'),
    managerUserId: area.user._id,
  });
  if (!record) throw AppError.notFound('Customer record', recordId);
  await assertPhoneFree(record.stallId, input.phone, String(record._id));

  record.customerName = input.customerName.trim();
  record.phone = input.phone;
  record.locality = input.locality.trim();
  record.appDownloaded = input.appDownloaded;
  record.orderPlaced = input.orderPlaced;
  record.notes = input.notes?.trim() || '';
  await record.save();
  return formatRecord(record.toObject() as unknown as Record<string, unknown>);
}

function todayStartIst(): Date {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  return new Date(`${ymd}T00:00:00+05:30`);
}

export async function deleteMyRecord(email: string, recordId: string) {
  const area = await loadAreaContext(email);
  const removed = await StallCustomerRecord.findOne({
    ...recordScope(area),
    _id: oid(recordId, 'record'),
    managerUserId: area.user._id,
  });
  if (!removed) throw AppError.notFound('Customer record', recordId);
  if (removed.createdAt && removed.createdAt < todayStartIst()) {
    throw AppError.conflict(
      "Records from earlier days count towards stall earnings and can't be deleted here. Ask an admin to remove it.",
      'RECORD_LOCKED',
    );
  }
  const id = String(removed._id);
  await removed.deleteOne();
  await recordAuditLog({
    module: 'stall-my-records',
    action: 'record_delete_self',
    entityType: 'StallCustomerRecord',
    entityId: id,
    userId: String(area.user._id),
    severity: 'warning',
    details: {
      old: {
        customerName: removed.customerName,
        phone: removed.phone,
        stallCode: removed.stallCode,
        appDownloaded: removed.appDownloaded,
        orderPlaced: removed.orderPlaced,
      },
      new: null,
    },
  });
  return { id };
}
