import bcrypt from 'bcryptjs';
import mongoose, { Types } from 'mongoose';
import { DarkStore } from '../store/dark-store.model';
import { AdminDirectoryUser } from '../admin/admin-directory.model';
import { DashboardLoginUser } from '../admin/admin-login.model';
import { ContainerStall, StallCustomerRecord } from './stall.model';
import { StallEmployee } from '../stall-network/stall-network.models';
import { AppError } from '../../utils/AppError';
import { claimPublicId } from '../../utils/publicUserId';
import { getDefaultPermissionsForRole } from '../../config/permissions';
import { recordAuditLog } from '../../services/audit.service';
import type { CreateManagerInput, CreateStallInput, RecordInput, UpdateManagerInput } from './stall-manager.validation';

const STALL_ROLE = 'stall_manager';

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
  return {
    user,
    stalls,
    ownStall,
    darkStoreCode: store?.code || stalls[0]?.darkStoreCode || darkStoreCode,
    darkStoreName: store?.name || stalls[0]?.darkStoreName || meta?.darkStoreName || darkStoreCode,
    areaName,
  };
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

export async function updateStallStatus(stallId: string, status: 'active' | 'inactive') {
  const stall = await ContainerStall.findById(oid(stallId, 'stall'));
  if (!stall) throw AppError.notFound('Container stall', stallId);
  stall.status = status;
  await stall.save();
  await recordAuditLog({
    module: 'stalls',
    action: 'stall_status',
    entityType: 'ContainerStall',
    entityId: String(stall._id),
    details: { status },
  });
  return { id: String(stall._id), status: stall.status };
}

export async function listManagers() {
  const users = await AdminDirectoryUser.find({ role: STALL_ROLE }).sort({ createdAt: -1 }).lean();
  return users.map((user) => {
    const meta = asAssignment(user.metadata);
    return {
      id: String(user._id),
      name: user.name,
      email: user.email,
      phone: meta?.phone || '',
      status: user.status === 'active' ? 'active' : 'inactive',
      stallId: meta?.stallId || '',
      stallCode: meta?.stallCode || '',
      stallName: meta?.stallName || '',
      darkStoreName: meta?.darkStoreName || '',
      areaName: meta?.areaName || '',
    };
  });
}

export async function createManager(input: CreateManagerInput) {
  const email = input.email.toLowerCase().trim();
  const existingDir = await AdminDirectoryUser.findOne({ email });
  if (existingDir) throw AppError.conflict('A user with this email already exists', 'USER_EXISTS');
  const existingLogin = await DashboardLoginUser.findOne({ email });
  if (existingLogin) throw AppError.conflict('A login with this email already exists', 'USER_EXISTS');

  const stall = await ContainerStall.findById(oid(input.stallId, 'stall'));
  if (!stall) throw AppError.notFound('Container stall', input.stallId);
  if (stall.status !== 'active') throw AppError.badRequest('Activate the container stall before assigning a manager');

  if (stall.managerUserId) {
    const current = await AdminDirectoryUser.findById(stall.managerUserId).select('status name');
    if (current && current.status === 'active') {
      throw AppError.conflict(`${current.name} is already the active manager of this stall`, 'STALL_HAS_MANAGER');
    }
  }

  const assignment: Assignment = {
    stallId: String(stall._id),
    stallCode: stall.code,
    stallName: stall.name,
    darkStoreId: String(stall.darkStoreId),
    darkStoreCode: stall.darkStoreCode,
    darkStoreName: stall.darkStoreName,
    areaName: stall.areaName,
    phone: input.phone,
  };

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

  stall.managerUserId = created._id;
  await stall.save();

  await recordAuditLog({
    module: 'stalls',
    action: 'manager_create',
    entityType: 'StallManager',
    entityId: String(created._id),
    details: { email, stallCode: stall.code, darkStoreCode: stall.darkStoreCode },
  });

  return {
    manager: {
      id: String(created._id),
      name: created.name,
      email,
      phone: input.phone,
      status: 'active' as const,
      stallId: assignment.stallId,
      stallCode: assignment.stallCode,
      stallName: assignment.stallName,
      darkStoreName: assignment.darkStoreName,
      areaName: assignment.areaName,
    },
    credentials: { email, password: input.password },
  };
}

export async function deleteManager(managerId: string) {
  const user = await AdminDirectoryUser.findOne({ _id: oid(managerId, 'manager'), role: STALL_ROLE });
  if (!user) throw AppError.notFound('Stall manager', managerId);
  const meta = asAssignment(user.metadata);
  if (meta?.stallId) {
    await ContainerStall.updateOne({ _id: meta.stallId, managerUserId: user._id }, { $unset: { managerUserId: 1 } });
  }
  await DashboardLoginUser.deleteOne({ email: user.email });
  await user.deleteOne();
  await recordAuditLog({
    module: 'stalls',
    action: 'manager_delete',
    entityType: 'StallManager',
    entityId: managerId,
    details: { email: user.email, stallCode: meta?.stallCode || '' },
  });
  return { id: managerId };
}

export async function deleteStall(stallId: string) {
  const stall = await ContainerStall.findById(oid(stallId, 'stall'));
  if (!stall) throw AppError.notFound('Container stall', stallId);
  const removedRecords = await StallCustomerRecord.deleteMany({ stallId: stall._id });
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
    details: { stallCode: stall.code, recordsRemoved: removedRecords.deletedCount },
  });
  return { id: stallId };
}

export async function updateManager(managerId: string, input: UpdateManagerInput) {
  const user = await AdminDirectoryUser.findOne({ _id: oid(managerId, 'manager'), role: STALL_ROLE });
  if (!user) throw AppError.notFound('Stall manager', managerId);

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
    details: { status: user.status, passwordReset: Boolean(issuedPassword) },
  });

  const meta = asAssignment(user.metadata);
  return {
    manager: {
      id: String(user._id),
      name: user.name,
      email: user.email,
      phone: meta?.phone || '',
      status: user.status === 'active' ? 'active' : 'inactive',
      stallId: meta?.stallId || '',
      stallCode: meta?.stallCode || '',
      stallName: meta?.stallName || '',
      darkStoreName: meta?.darkStoreName || '',
      areaName: meta?.areaName || '',
    },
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
  const stallIds = area.stalls.map((stall) => stall._id);
  const areaFilter = stallIds.length ? { stallId: { $in: stallIds } } : { darkStoreCode: area.darkStoreCode };
  const mineFilter = { ...areaFilter, managerUserId: area.user._id };
  const [stats, myStats, grouped] = await Promise.all([
    countStats(areaFilter),
    countStats(mineFilter),
    StallCustomerRecord.aggregate([
      { $match: stallIds.length ? { stallId: { $in: stallIds } } : { darkStoreCode: area.darkStoreCode } },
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
    stalls: area.stalls.map((stall) => {
      const row = counts.get(String(stall._id));
      return {
        id: String(stall._id),
        code: stall.code,
        name: stall.name,
        status: stall.status,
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
  const stallIds = area.stalls.map((stall) => stall._id);
  const rows = await StallCustomerRecord.find(
    stallIds.length ? { stallId: { $in: stallIds } } : { darkStoreCode: area.darkStoreCode },
  )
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
  const stall = area.stalls.find((item) => String(item._id) === requested) || (area.stalls.length === 1 ? area.stalls[0] : undefined);
  if (!stall) throw AppError.badRequest('Choose a stall in your dark store area.');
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
  const stallIds = area.stalls.map((stall) => stall._id);
  const record = await StallCustomerRecord.findOne({
    _id: oid(recordId, 'record'),
    managerUserId: area.user._id,
    stallId: { $in: stallIds },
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

export async function deleteMyRecord(email: string, recordId: string) {
  const area = await loadAreaContext(email);
  const stallIds = area.stalls.map((stall) => stall._id);
  const removed = await StallCustomerRecord.findOne({
    _id: oid(recordId, 'record'),
    managerUserId: area.user._id,
    stallId: { $in: stallIds },
  });
  if (!removed) throw AppError.notFound('Customer record', recordId);
  const id = String(removed._id);
  await removed.deleteOne();
  return { id };
}
