import type { Request } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { emitToPicker } from '../../services/realtime.service';
import { auditAdminAction } from '../admin/admin-audit';
import { assertDarkStoreAccess } from '../admin/staff-scope';
import { actorAdminId } from '../hhd/hhd-picker-link.service';
import { workerHubIsLocked } from './picker.config';
import { ensureOperationalHubs, resolveWarehouseKey } from './picker.hub';
import {
  PickerActionLog,
  PickerNotification,
  PickerUser,
  PickerWorkLocation,
} from './picker.models';
import { PickerBulkBatch } from './picker.rider.models';
import {
  collectHubKeys,
  summarizeHubChange,
  type HubChangeCarrier,
  type HubChangeView,
} from './hub-change.shape';

export { collectHubKeys, summarizeHubChange } from './hub-change.shape';
export type { HubChangeView } from './hub-change.shape';

const ACTIVE_BATCH = ['assigned', 'loading', 'ready', 'dispatched', 'in_transit'];

type WorkforceRole = 'rider' | 'picker';

interface HubRow {
  key: string;
  name: string;
  address: string | null;
  type?: string;
}

export interface AppHubChangeStatus {
  current: { id: string | null; name: string | null; address: string | null };
  locked: boolean;
  request: {
    status: 'pending' | 'rejected';
    toHubKey: string;
    toHubName: string;
    fromHubName: string | null;
    reason: string;
    requestedAt: string;
    decisionNote: string | null;
  } | null;
  notice: {
    fromHubName: string | null;
    toHubName: string;
    changedAt: string;
    acknowledged: boolean;
  } | null;
}

function roleOf(user: { workforceRole?: string | null }): WorkforceRole {
  return user.workforceRole === 'rider' ? 'rider' : 'picker';
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function hubNameMap(keys: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(keys.map((key) => String(key || '').trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const docs = await PickerWorkLocation.find({ warehouseKey: { $in: unique } })
    .select('warehouseKey name')
    .lean() as Array<{ warehouseKey?: string; name?: string }>;
  const names = new Map<string, string>();
  for (const doc of docs) {
    if (doc.warehouseKey && doc.name) names.set(String(doc.warehouseKey), doc.name);
  }
  return names;
}

export async function hubChangeFor(user: Parameters<typeof summarizeHubChange>[0]): Promise<HubChangeView> {
  return summarizeHubChange(user, await hubNameMap(collectHubKeys(user)));
}

async function loadWorker(userId: string) {
  if (!mongoose.isValidObjectId(userId)) throw AppError.notFound('Worker', userId);
  const user = await PickerUser.findById(userId)
    .select('workforceRole status approvedAt currentLocationId activeOrderId hhdUserId name hubChangeRequest hubChangeNotice')
    .lean();
  if (!user) throw AppError.notFound('Worker', userId);
  return user as {
    _id: mongoose.Types.ObjectId;
    workforceRole?: string;
    status?: string;
    approvedAt?: Date | null;
    currentLocationId?: string | null;
    activeOrderId?: string | null;
    hhdUserId?: unknown;
    name?: string;
    hubChangeRequest?: {
      status?: 'pending' | 'approved' | 'rejected' | null;
      fromHubKey?: string | null;
      toHubKey?: string;
      reason?: string;
      requestedAt?: Date;
      decisionNote?: string;
    } | null;
    hubChangeNotice?: {
      fromHubKey?: string | null;
      toHubKey?: string;
      changedAt?: Date;
      source?: 'request' | 'admin';
      acknowledgedAt?: Date | null;
    } | null;
  };
}

async function currentHubKey(raw?: string | null): Promise<string | null> {
  const value = String(raw || '').trim();
  if (!value) return null;
  return (await resolveWarehouseKey(value, { fallbackToDefault: false })) || value;
}

async function resolveHub(hubId: string): Promise<HubRow> {
  await ensureOperationalHubs();
  const key = await resolveWarehouseKey(hubId, { fallbackToDefault: false });
  if (!key) throw AppError.notFound('Hub', hubId);
  const hub = await PickerWorkLocation.findOne({ warehouseKey: key })
    .select('warehouseKey name address type isActive')
    .lean() as { warehouseKey?: string; name?: string; address?: string; type?: string; isActive?: boolean } | null;
  if (!hub?.warehouseKey) throw AppError.notFound('Hub', hubId);
  if (hub.isActive === false) throw AppError.conflict('That hub is no longer active. Choose another.', 'HUB_INACTIVE');
  return { key: hub.warehouseKey, name: hub.name || hub.warehouseKey, address: hub.address || null, type: hub.type };
}

async function assertNoLiveJob(userId: mongoose.Types.ObjectId, activeOrderId?: string | null): Promise<void> {
  if (activeOrderId) {
    throw AppError.conflict('Finish the active delivery before changing hub.', 'ACTIVE_JOB_IN_PROGRESS');
  }
  const batch = await PickerBulkBatch.exists({ pickerId: userId, status: { $in: ACTIVE_BATCH } });
  if (batch) throw AppError.conflict('Finish the active bulk batch before changing hub.', 'ACTIVE_JOB_IN_PROGRESS');
}

async function namesFor(user: { currentLocationId?: string | null; hubChangeRequest?: { fromHubKey?: string | null; toHubKey?: string | null } | null; hubChangeNotice?: { fromHubKey?: string | null; toHubKey?: string | null } | null }, extra: string[] = []) {
  return hubNameMap([
    String(user.currentLocationId || ''),
    ...collectHubKeys(user),
    ...extra,
  ]);
}

function appStatus(
  user: Awaited<ReturnType<typeof loadWorker>>,
  names: Map<string, string>,
  current: HubRow | null,
): AppHubChangeStatus {
  const request = user.hubChangeRequest;
  const open = request?.status === 'pending' || request?.status === 'rejected';
  const requestedAt = open ? iso(request?.requestedAt) : null;
  const notice = user.hubChangeNotice;
  const changedAt = notice?.toHubKey ? iso(notice.changedAt) : null;
  const showNotice = Boolean(changedAt && notice?.toHubKey && !notice.acknowledgedAt);
  return {
    current: {
      id: current?.key || user.currentLocationId || null,
      name: current?.name || (user.currentLocationId ? names.get(user.currentLocationId) || user.currentLocationId : null),
      address: current?.address || null,
    },
    locked: workerHubIsLocked(user),
    request: open && requestedAt && request?.toHubKey
      ? {
          status: request.status === 'rejected' ? 'rejected' : 'pending',
          toHubKey: request.toHubKey,
          toHubName: names.get(request.toHubKey) || request.toHubKey,
          fromHubName: request.fromHubKey ? names.get(request.fromHubKey) || request.fromHubKey : null,
          reason: String(request.reason || '').trim(),
          requestedAt,
          decisionNote: request.status === 'rejected' ? String(request.decisionNote || '').trim() || null : null,
        }
      : null,
    notice: showNotice && notice?.toHubKey
      ? {
          fromHubName: notice.fromHubKey ? names.get(notice.fromHubKey) || notice.fromHubKey : null,
          toHubName: names.get(notice.toHubKey) || current?.name || notice.toHubKey,
          changedAt: changedAt!,
          acknowledged: false,
        }
      : null,
  };
}

export async function getAppHubChange(userId: string): Promise<AppHubChangeStatus> {
  const user = await loadWorker(userId);
  const names = await namesFor(user);
  const key = await currentHubKey(user.currentLocationId);
  const current = key
    ? await PickerWorkLocation.findOne({ warehouseKey: key }).select('warehouseKey name address').lean() as { warehouseKey?: string; name?: string; address?: string } | null
    : null;
  return appStatus(user, names, current?.warehouseKey
    ? { key: current.warehouseKey, name: current.name || current.warehouseKey, address: current.address || null }
    : key
      ? { key, name: names.get(key) || key, address: null }
      : null);
}

export async function requestHubChange(userId: string, hubId: string, reason: string): Promise<AppHubChangeStatus> {
  const user = await loadWorker(userId);
  if (!workerHubIsLocked(user)) {
    throw AppError.forbidden(
      'Your hub can still be chosen during signup. After approval, send a hub change request.',
      'HUB_NOT_LOCKED',
    );
  }
  const note = String(reason || '').trim();
  if (note.length < 5) throw AppError.badRequest('Tell us why you want to move, in at least 5 characters.');
  if (note.length > 300) throw AppError.badRequest('Keep the reason under 300 characters.');
  if (user.hubChangeRequest?.status === 'pending') {
    throw AppError.conflict('You already have a hub change waiting for approval.', 'HUB_CHANGE_PENDING');
  }
  const hub = await resolveHub(hubId);
  if (hub.key === await currentHubKey(user.currentLocationId)) {
    throw AppError.badRequest('You are already at that hub.');
  }

  const updated = await PickerUser.findOneAndUpdate(
    { _id: user._id, 'hubChangeRequest.status': { $ne: 'pending' } },
    {
      $set: {
        hubChangeRequest: {
          status: 'pending',
          fromHubKey: user.currentLocationId || null,
          toHubKey: hub.key,
          reason: note,
          requestedAt: new Date(),
          decidedAt: null,
          decidedBy: null,
          decisionNote: '',
        },
      },
    },
    { new: true },
  ).select('workforceRole status approvedAt currentLocationId hubChangeRequest hubChangeNotice').lean();
  if (!updated) throw AppError.conflict('You already have a hub change waiting for approval.', 'HUB_CHANGE_PENDING');
  return getAppHubChange(userId);
}

export async function acknowledgeHubChange(userId: string): Promise<AppHubChangeStatus> {
  await PickerUser.updateOne(
    { _id: userId, 'hubChangeNotice.toHubKey': { $exists: true } },
    { $set: { 'hubChangeNotice.acknowledgedAt': new Date() } },
  );
  return getAppHubChange(userId);
}

export async function listAssignableHubs(): Promise<Array<{ id: string; name: string; address: string | null; type: string }>> {
  await ensureOperationalHubs();
  const rows = await PickerWorkLocation.find({ isActive: { $ne: false } })
    .select('warehouseKey name address type')
    .sort({ name: 1 })
    .lean() as Array<{ warehouseKey?: string; name?: string; address?: string; type?: string }>;
  return rows
    .filter((row) => row.warehouseKey)
    .map((row) => ({
      id: String(row.warehouseKey),
      name: row.name || String(row.warehouseKey),
      address: row.address || null,
      type: row.type || 'darkstore',
    }));
}

async function applyHub(
  user: Awaited<ReturnType<typeof loadWorker>>,
  hub: HubRow,
  source: 'request' | 'admin',
  req: Request,
): Promise<HubChangeView> {
  await assertDarkStoreAccess(req, user.currentLocationId);
  await assertNoLiveJob(user._id, user.activeOrderId);
  const fromKey = await currentHubKey(user.currentLocationId);
  if (hub.key === fromKey) {
    throw AppError.badRequest('This person is already at that hub.');
  }

  const pending = user.hubChangeRequest?.status === 'pending' ? user.hubChangeRequest : null;
  const requestUpdate = pending
    ? pending.toHubKey === hub.key
      ? {
          ...pending,
          status: 'approved' as const,
          decidedAt: new Date(),
          decidedBy: actorAdminId(req) || null,
          decisionNote: '',
        }
      : {
          ...pending,
          status: 'rejected' as const,
          decidedAt: new Date(),
          decidedBy: actorAdminId(req) || null,
          decisionNote: `Hub was set to ${hub.name} instead.`,
        }
    : user.hubChangeRequest;

  const $set: Record<string, unknown> = {
    currentLocationId: hub.key,
    hubChangeNotice: {
      fromHubKey: fromKey,
      toHubKey: hub.key,
      changedAt: new Date(),
      source,
      acknowledgedAt: null,
    },
  };
  if (hub.type === 'warehouse' || hub.type === 'darkstore') $set.locationType = hub.type;
  if (requestUpdate) $set.hubChangeRequest = requestUpdate;

  const updated = await PickerUser.findByIdAndUpdate(user._id, { $set }, { new: true })
    .select('hhdUserId workforceRole currentLocationId hubChangeRequest hubChangeNotice name')
    .lean() as (HubChangeCarrier & { hhdUserId?: unknown; name?: string }) | null;

  const fromName = fromKey ? (await hubNameMap([fromKey])).get(fromKey) || fromKey : 'no hub';
  const body = source === 'request'
    ? `Your hub change was approved. You now work from ${hub.name}.`
    : `Your hub was changed from ${fromName} to ${hub.name}.`;
  PickerNotification.create({
    userId: user._id,
    type: 'hub_changed',
    title: 'Hub changed',
    body,
    data: { fromHubKey: fromKey, toHubKey: hub.key, toHubName: hub.name },
  }).catch(() => undefined);
  PickerActionLog.create({
    userId: user._id,
    action: 'HUB_CHANGED',
    details: { fromHubKey: fromKey, toHubKey: hub.key, source, adminId: actorAdminId(req) || undefined },
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  }).catch(() => undefined);
  emitToPicker(String(user._id), 'workforce:hub-changed', { hubId: hub.key, hubName: hub.name, fromHubKey: fromKey });
  if (updated?.hhdUserId) {
    const { refreshHhdHub } = await import('../../realtime/orderRealtime');
    void refreshHhdHub(String(updated.hhdUserId)).catch(() => undefined);
  }

  const role = roleOf(user);
  await auditAdminAction(req, {
    module: role === 'rider' ? 'rider-dir' : 'picker-dir',
    action: 'hub_change',
    entityType: role === 'rider' ? 'Rider' : 'Picker',
    entityId: String(user._id),
    details: { fromHubKey: fromKey, toHubKey: hub.key, toHubName: hub.name, source },
  });

  return hubChangeFor(updated || user);
}

export async function adminSetHub(userId: string, hubId: string, role: WorkforceRole, req: Request): Promise<HubChangeView> {
  const user = await loadWorker(userId);
  if (roleOf(user) !== role) throw AppError.notFound(role === 'rider' ? 'Rider' : 'Picker', userId);
  const hub = await resolveHub(hubId);
  return applyHub(user, hub, 'admin', req);
}

export async function decideHubChange(
  userId: string,
  role: WorkforceRole,
  decision: string,
  note: string,
  req: Request,
): Promise<HubChangeView> {
  const user = await loadWorker(userId);
  if (roleOf(user) !== role) throw AppError.notFound(role === 'rider' ? 'Rider' : 'Picker', userId);
  await assertDarkStoreAccess(req, user.currentLocationId);
  const request = user.hubChangeRequest;
  if (request?.status !== 'pending' || !request.toHubKey) {
    throw AppError.badRequest('There is no hub change request waiting for a decision.');
  }
  if (decision === 'approve') return applyHub(user, await resolveHub(request.toHubKey), 'request', req);
  if (decision !== 'reject') throw AppError.badRequest('Decision must be approve or reject.');

  const reason = String(note || '').trim();
  if (reason.length > 300) throw AppError.badRequest('Keep the note under 300 characters.');
  const updated = await PickerUser.findByIdAndUpdate(
    user._id,
    {
      $set: {
        hubChangeRequest: {
          ...request,
          status: 'rejected',
          decidedAt: new Date(),
          decidedBy: actorAdminId(req) || null,
          decisionNote: reason,
        },
      },
    },
    { new: true },
  ).select('workforceRole currentLocationId hubChangeRequest hubChangeNotice name').lean() as HubChangeCarrier | null;

  PickerNotification.create({
    userId: user._id,
    type: 'hub_change_rejected',
    title: 'Hub change declined',
    body: reason || 'Your hub change request was not approved.',
    data: { toHubKey: request.toHubKey },
  }).catch(() => undefined);
  await auditAdminAction(req, {
    module: role === 'rider' ? 'rider-dir' : 'picker-dir',
    action: 'hub_change_reject',
    entityType: role === 'rider' ? 'Rider' : 'Picker',
    entityId: String(user._id),
    severity: 'warning',
    details: { toHubKey: request.toHubKey, note: reason || null },
  });
  return hubChangeFor(updated || user);
}
