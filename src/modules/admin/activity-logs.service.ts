import mongoose from 'mongoose';
import { AuditLogModel } from '../../services/audit.service';
import { AdminDirectoryUser } from './admin-directory.model';
import { DashboardLoginUser } from './admin-login.model';
import { AppError } from '../../utils/AppError';
import { startOfIstDay } from '../../utils/istDate';
import { Order } from '../orders/order.model';
import { RefundRequest } from '../orders/refund-request.model';
import { HHDAssignmentLog } from '../hhd/hhd.models';
import { InventoryAdjustment as WarehouseAdjustment } from '../warehouse/warehouse.models';
import { InventoryAdjustment as DarkstoreAdjustment } from '../darkstore/darkstore.models';
import { PickerActionLog, PickerUser } from '../picker/picker.models';

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type Actor = { name: string; email: string };

function actorIdOf(userId: unknown): string {
  if (!userId) return '';
  if (typeof userId === 'object' && userId !== null && '_id' in (userId as object)) {
    return String((userId as { _id: unknown })._id);
  }
  return String(userId);
}

/** Audit rows store the login-user id, which has no mongoose ref. Resolve names from both user collections. */
async function resolveActors(ids: unknown[]): Promise<Map<string, Actor>> {
  const objectIds = [...new Set(ids.map(actorIdOf).filter((id) => mongoose.isValidObjectId(id)))];
  const map = new Map<string, Actor>();
  if (objectIds.length === 0) return map;

  const [loginUsers, directoryUsers] = await Promise.all([
    DashboardLoginUser.find({ _id: { $in: objectIds } }).select('name email').lean(),
    AdminDirectoryUser.find({ _id: { $in: objectIds } }).select('name email').lean(),
  ]);

  const put = (user: { _id: unknown; name?: string; email?: string }) => {
    const id = String(user._id);
    const email = user.email || '';
    const name = (user.name || '').trim() || email || 'System';
    const existing = map.get(id);
    if (!existing || existing.name === 'System' || existing.name === existing.email) {
      map.set(id, { name, email: email || existing?.email || '' });
    }
  };
  loginUsers.forEach(put);
  directoryUsers.forEach(put);
  return map;
}

function displayValue(value: unknown): string {
  if (value == null || value === '') return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// --- Sessions (AuditLog-based; JWT is stateless, so "revoke" is a logged event) -----------

const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1h';

function parseExpiryToMs(expiry: string): number {
  const match = String(expiry || '1h').trim().match(/^(\d+)([smhd])$/i);
  if (!match) return 60 * 60 * 1000;
  const n = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
  return n * (multipliers[unit] || 60 * 60 * 1000);
}
const SESSION_TTL_MS = parseExpiryToMs(JWT_EXPIRES_IN);

export async function getSessions(userId?: string, limit = 50) {
  const limitNum = Math.min(limit, 100);
  const query: Record<string, unknown> = { module: 'auth', action: 'login_success' };
  if (userId) query.userId = userId;

  const logs = await AuditLogModel.find(query).sort({ createdAt: -1 }).limit(limitNum).lean();
  const actors = await resolveActors(logs.map((log) => (log as { userId?: unknown }).userId));

  const sessionIds = logs.map((log: any) => String(log._id));
  const revokedIds = new Set<string>();

  if (sessionIds.length > 0) {
    const revokedLogs = await AuditLogModel.find({
      module: 'auth',
      action: 'session_revoked',
      $or: [{ entityId: { $in: sessionIds } }, { 'details.revokedSessionId': { $in: sessionIds } }],
    })
      .select('entityId details')
      .lean();
    revokedLogs.forEach((entry: any) => {
      if (entry.entityId) revokedIds.add(String(entry.entityId));
      if (entry.details?.revokedSessionId) revokedIds.add(String(entry.details.revokedSessionId));
    });
  }

  const now = Date.now();
  return logs.map((log: any) => {
    const actor = actors.get(actorIdOf(log.userId));
    const user = actor ? { _id: actorIdOf(log.userId), name: actor.name, email: actor.email } : null;
    const ua = log.userAgent || '';
    let deviceType = 'desktop';
    if (/mobile|android|iphone|ipad/i.test(ua)) deviceType = 'mobile';
    else if (/laptop|macintosh|windows/i.test(ua)) deviceType = 'laptop';

    const id = String(log._id);
    const loginAt = log.createdAt ? new Date(log.createdAt).getTime() : now;
    const isRevoked = revokedIds.has(id);
    const withinTokenTtl = now - loginAt <= SESSION_TTL_MS;
    const status = !isRevoked && withinTokenTtl ? 'active' : 'inactive';

    return {
      id,
      userId: user?._id?.toString() || log.userId?.toString() || '',
      userName: user?.name || 'Unknown',
      userEmail: user?.email || log.details?.email || '—',
      device: ua || 'Unknown',
      deviceType,
      ipAddress: log.ipAddress || '—',
      location: '—',
      lastActivity: log.createdAt?.toISOString() || new Date().toISOString(),
      status,
    };
  });
}

export async function revokeSession(sessionId: string, actorId?: string, actorLabel?: string, reason?: string, ip?: string, userAgent?: string) {
  const now = new Date();
  await AuditLogModel.create({
    module: 'auth',
    action: 'session_revoked',
    entityType: 'session',
    entityId: String(sessionId),
    userId: actorId && mongoose.isValidObjectId(actorId) ? actorId : undefined,
    severity: 'warning',
    details: { revokedSessionId: String(sessionId), reason: reason || 'Revoked from admin dashboard', revokedBy: actorLabel || 'admin' },
    ipAddress: ip,
    userAgent,
    createdAt: now,
  });
  return { id: String(sessionId), status: 'inactive', revokedAt: now.toISOString() };
}

// --- Access logs -----------------------------------------------------------------------------

const ACTION_MAP: Record<string, string> = {
  login_success: 'login',
  login_failure: 'failed_login',
  user_create: 'update_user',
  user_update: 'update_user',
  user_delete: 'update_user',
  role_assign: 'assign_role',
  permissions_update: 'update_permissions',
  user_suspend: 'suspend_user',
  picker_approved: 'picker_approved',
  picker_rejected: 'picker_rejected',
  picker_blocked: 'picker_blocked',
  picker_unblocked: 'picker_unblocked',
  order_cancelled: 'order_cancelled',
  device_assigned: 'device_assigned',
  device_returned: 'device_returned',
};

export interface AccessLogFilter {
  userId?: string;
  action?: string;
  status?: 'failed' | 'success';
  startDate?: string;
  endDate?: string;
  page?: string | number;
  limit?: string | number;
}

export async function getAccessLogs(filter: AccessLogFilter) {
  const conditions: Record<string, unknown>[] = [{ module: { $in: ['auth', 'admin'] } }];
  if (filter.userId) conditions.push({ userId: filter.userId });
  if (filter.action) {
    const backendActions = Object.entries(ACTION_MAP).filter(([, front]) => front === filter.action).map(([back]) => back);
    if (backendActions.length > 0) conditions.push({ action: { $in: backendActions } });
  }
  if (filter.status === 'failed') {
    conditions.push({ $or: [{ action: 'login_failure' }, { severity: { $in: ['error', 'critical'] } }] });
  } else if (filter.status === 'success') {
    conditions.push({ action: { $ne: 'login_failure' } });
    conditions.push({ severity: { $nin: ['error', 'critical'] } });
  }
  if (filter.startDate || filter.endDate) {
    const createdAt: Record<string, Date> = {};
    if (filter.startDate) createdAt.$gte = new Date(filter.startDate);
    if (filter.endDate) createdAt.$lte = new Date(filter.endDate);
    conditions.push({ createdAt });
  }

  const query = conditions.length > 1 ? { $and: conditions } : conditions[0];

  const page = parseInt(String(filter.page ?? 1), 10) || 1;
  const limit = parseInt(String(filter.limit ?? 50), 10) || 50;
  const skip = (page - 1) * limit;

  const [logs, total] = await Promise.all([
    AuditLogModel.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    AuditLogModel.countDocuments(query),
  ]);
  const actors = await resolveActors(logs.map((log) => (log as { userId?: unknown }).userId));

  const data = logs.map((log: any) => {
    const actor = actors.get(actorIdOf(log.userId));
    const user = actor ? { _id: actorIdOf(log.userId), name: actor.name, email: actor.email } : null;
    const frontendAction = ACTION_MAP[log.action] || log.action;
    const logStatus = log.action === 'login_failure' || ['error', 'critical'].includes(log.severity) ? 'failed' : 'success';
    const details = typeof log.details === 'object' ? JSON.stringify(log.details) : log.details || '';
    return {
      id: String(log._id),
      timestamp: log.createdAt?.toISOString() || new Date().toISOString(),
      userId: log.userId ? user?._id?.toString() || log.userId.toString() : 'unknown',
      userName: user?.name || 'Unknown',
      userEmail: user?.email || log.details?.email || '—',
      action: frontendAction,
      details,
      status: logStatus,
      ipAddress: log.ipAddress,
      browser: log.userAgent,
    };
  });

  return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
}

// --- Audit logs (dedicated /audit/logs viewer, richer detail shape than access-logs) -------

function diffPair(details: Record<string, unknown>, changes: Array<Record<string, unknown>>): { oldValue: string; newValue: string } {
  if (changes.length) {
    return {
      oldValue: changes.map((c) => `${c.field || c.key || 'field'}: ${displayValue(c.oldValue ?? c.before)}`).join(' · '),
      newValue: changes.map((c) => `${c.field || c.key || 'field'}: ${displayValue(c.newValue ?? c.after)}`).join(' · '),
    };
  }
  const before = details.before ?? details.oldValue ?? details.old;
  const after = details.after ?? details.newValue ?? details.new;
  if (before != null || after != null) {
    return { oldValue: displayValue(before), newValue: displayValue(after) };
  }
  const summary = typeof details.message === 'string' ? details.message : typeof details.description === 'string' ? details.description : '';
  if (summary) return { oldValue: '—', newValue: summary };
  const skip = new Set(['changes', 'message', 'description']);
  const keys = Object.keys(details).filter((key) => !skip.has(key) && details[key] != null && details[key] !== '');
  if (keys.length === 0) return { oldValue: '—', newValue: '—' };
  return { oldValue: '—', newValue: keys.slice(0, 4).map((key) => `${key}: ${displayValue(details[key])}`).join(' · ') };
}

function transformAuditLog(log: any, actors: Map<string, Actor> = new Map()) {
  if (!log) return null;
  const details = log.details && typeof log.details === 'object' && !Array.isArray(log.details) ? log.details : {};
  const actor = actors.get(actorIdOf(log.userId));
  const userName = actor?.name || details.name || details.actor || details.performedBy || details.email || 'System';
  const userEmail = actor?.email || (typeof details.email === 'string' ? details.email : '');
  const description = typeof log.details === 'string' ? log.details : details.message || details.description || (Object.keys(details).length ? JSON.stringify(details) : '');
  const changes = Array.isArray(details.changes) ? details.changes : [];
  const diff = diffPair(details, changes);
  const severity = log.severity === 'error' ? 'warning' : log.severity || 'info';
  const timestamp = log.createdAt ? new Date(log.createdAt).toISOString() : new Date().toISOString();
  const resource = log.entityType || details.entityType || details.entity || 'N/A';
  const resourceId = log.entityId || details.entityId || details.entity_id || '';
  const record = resourceId || resource;
  const ip = log.ipAddress || details.ip || 'N/A';

  return {
    id: log._id?.toString?.(),
    timestamp,
    createdAt: timestamp,
    user: userName,
    userEmail,
    action: log.action || 'view',
    event: log.action || 'view',
    module: log.module || details.module || 'config',
    resource,
    resourceId,
    record,
    recordId: record,
    severity: ['info', 'warning', 'critical', 'success'].includes(severity) ? severity : 'info',
    description,
    ipAddress: ip,
    ip,
    deviceIp: ip,
    userAgent: log.userAgent || '',
    oldValue: diff.oldValue,
    newValue: diff.newValue,
    before: diff.oldValue,
    after: diff.newValue,
    role: 'Admin' as 'Customer' | 'Picker' | 'Rider' | 'Admin',
    details: readableDetails(details, diff),
    changes: changes.length
      ? changes.map((c: any) => ({ field: c.field || c.key || 'field', oldValue: displayValue(c.oldValue ?? c.before), newValue: displayValue(c.newValue ?? c.after) }))
      : undefined,
    metadata: Object.keys(details).length ? details : undefined,
  };
}

export interface AuditLogFilter {
  module?: string;
  action?: string;
  severity?: string;
  user?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
  page?: string | number;
  limit?: string | number;
}

export async function listAuditLogs(filter: AuditLogFilter) {
  const query: Record<string, unknown> = {};
  if (filter.module) query.module = filter.module;
  if (filter.action) query.action = filter.action;
  if (filter.severity) query.severity = filter.severity;

  const page = parseInt(String(filter.page ?? 1), 10) || 1;
  const limitNum = Math.min(parseInt(String(filter.limit ?? 100), 10) || 100, 200);

  if (filter.user?.trim()) {
    const re = new RegExp(escapeRegex(filter.user.trim()), 'i');
    const [directoryUsers, loginUsers] = await Promise.all([
      AdminDirectoryUser.find({ email: re }).select('_id').lean(),
      DashboardLoginUser.find({ email: re }).select('_id').lean(),
    ]);
    const users = [...directoryUsers, ...loginUsers];
    if (users.length > 0) {
      query.userId = { $in: users.map((u) => u._id) };
    } else {
      return { data: [], meta: { total: 0, page, limit: limitNum, pages: 0 } };
    }
  }

  if (filter.startDate || filter.endDate) {
    const createdAt: Record<string, Date> = {};
    if (filter.startDate) createdAt.$gte = new Date(filter.startDate);
    if (filter.endDate) {
      const end = new Date(filter.endDate);
      end.setHours(23, 59, 59, 999);
      createdAt.$lte = end;
    }
    query.createdAt = createdAt;
  }

  if (filter.search?.trim()) {
    const term = escapeRegex(filter.search.trim());
    const orFilters: Record<string, unknown>[] = [
      { module: { $regex: term, $options: 'i' } },
      { action: { $regex: term, $options: 'i' } },
      { entityType: { $regex: term, $options: 'i' } },
      { entityId: { $regex: term, $options: 'i' } },
      { 'details.message': { $regex: term, $options: 'i' } },
      { 'details.description': { $regex: term, $options: 'i' } },
      { 'details.email': { $regex: term, $options: 'i' } },
    ];
    const userMatch = { $or: [{ email: { $regex: term, $options: 'i' } }, { name: { $regex: term, $options: 'i' } }] };
    const [directoryUsers, loginUsers] = await Promise.all([
      AdminDirectoryUser.find(userMatch).select('_id').lean(),
      DashboardLoginUser.find(userMatch).select('_id').lean(),
    ]);
    const matchedUsers = [...directoryUsers, ...loginUsers];
    if (matchedUsers.length > 0) orFilters.push({ userId: { $in: matchedUsers.map((u) => u._id) } });
    query.$or = orFilters;
  }

  const skip = (page - 1) * limitNum;
  const [logs, total] = await Promise.all([
    AuditLogModel.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
    AuditLogModel.countDocuments(query),
  ]);
  const actors = await resolveActors(logs.map((log) => (log as { userId?: unknown }).userId));
  const adminEvents = logs.map((log) => transformAuditLog(log, actors)).filter(Boolean);

  const includeOperational =
    page === 1 && !filter.module && !filter.action && !filter.severity && !filter.user?.trim() && !filter.search?.trim() && !filter.startDate && !filter.endDate;
  const operational = includeOperational ? await loadOperationalAuditEvents(Math.min(limitNum, 80)) : [];

  const data = [...adminEvents, ...operational].sort((a, b) => String(b?.timestamp || '').localeCompare(String(a?.timestamp || '')));
  const mergedTotal = total + operational.length;

  return { data, meta: { total: mergedTotal, page, limit: limitNum, pages: Math.ceil(mergedTotal / limitNum) || 1 } };
}

type FeedEvent = NonNullable<ReturnType<typeof transformAuditLog>>;

function feedEvent(row: {
  id: string;
  at?: Date | string | null;
  user: string;
  action: string;
  module: string;
  role: AuditRole;
  record: string;
  oldValue: string;
  newValue: string;
  details?: string;
}): FeedEvent {
  const timestamp = row.at ? new Date(row.at).toISOString() : new Date(0).toISOString();
  const details = row.details || row.newValue || '';
  return {
    id: row.id,
    timestamp,
    createdAt: timestamp,
    user: row.user || 'System',
    userEmail: '',
    action: row.action,
    event: row.action,
    module: row.module,
    resource: row.module,
    resourceId: row.record,
    record: row.record,
    recordId: row.record,
    severity: 'info',
    description: details,
    ipAddress: '—',
    ip: '—',
    deviceIp: '—',
    userAgent: '',
    oldValue: row.oldValue || '—',
    newValue: row.newValue || '—',
    before: row.oldValue || '—',
    after: row.newValue || '—',
    role: row.role,
    details,
    changes: undefined,
    metadata: undefined,
  };
}

async function safeList<T>(query: Promise<T[]>): Promise<T[]> {
  try {
    return await query;
  } catch {
    return [];
  }
}

function inr(amount: unknown): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '—';
  return `?${n.toLocaleString('en-IN')}`;
}

type AuditRole = 'Customer' | 'Picker' | 'Rider' | 'Admin';

function readableDetails(details: Record<string, unknown>, diff: { oldValue: string; newValue: string }): string {
  if (typeof details.message === 'string' && details.message.trim()) return details.message.trim();
  if (typeof details.description === 'string' && details.description.trim()) return details.description.trim();
  const skip = new Set(['changes', 'message', 'description']);
  const parts = Object.keys(details)
    .filter((key) => !skip.has(key) && details[key] != null && details[key] !== '')
    .slice(0, 6)
    .map((key) => `${key}: ${displayValue(details[key])}`);
  if (parts.length) return parts.join(' · ');
  return diff.newValue && diff.newValue !== '—' ? diff.newValue : '';
}

function roleOfActor(actor: string): AuditRole {
  const value = actor.toLowerCase();
  if (value.includes('customer')) return 'Customer';
  if (value.includes('rider')) return 'Rider';
  if (value.includes('picker')) return 'Picker';
  return 'Admin';
}

function detailsLine(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || Array.isArray(value)) return displayValue(value);
  return Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry != null && entry !== '')
    .slice(0, 6)
    .map(([key, entry]) => `${key}: ${displayValue(entry)}`)
    .join(' · ');
}

/**
 * Orders, refunds, and stock changes are stored in their own collections, not `auditlogs`.
 * The dashboard tabs read one feed, so fold the latest of each into that feed.
 */
async function loadOperationalAuditEvents(perSource: number): Promise<FeedEvent[]> {
  const limit = Math.min(Math.max(perSource, 1), 80);
  const [refunds, cancelled, assignments, warehouseAdj, darkstoreAdj, pickerLogs, recentOrders] = await Promise.all([
    safeList(
      RefundRequest.find()
        .sort({ requestedAt: -1 })
        .limit(limit)
        .select('orderNumber amount status reasonText customerName requestedAt createdAt')
        .lean(),
    ),
    safeList(
      Order.find({ status: 'cancelled' })
        .sort({ updatedAt: -1 })
        .limit(limit)
        .select('orderNumber cancellationReason updatedAt')
        .lean(),
    ),
    safeList(
      HHDAssignmentLog.find()
        .sort({ createdAt: -1 })
        .limit(limit)
        .select('orderId action fromPickerName toPickerName adminId createdAt')
        .lean(),
    ),
    safeList(
      WarehouseAdjustment.find()
        .sort({ timestamp: -1 })
        .limit(limit)
        .select('id sku productName type change reason user timestamp')
        .lean(),
    ),
    safeList(
      DarkstoreAdjustment.find()
        .sort({ createdAt: -1 })
        .limit(limit)
        .select('adjustment_id sku product_name action quantity reason performed_by previous_stock new_stock createdAt')
        .lean(),
    ),
    safeList(
      PickerActionLog.find()
        .sort({ createdAt: -1 })
        .limit(limit)
        .select('userId action entityType entityId details createdAt')
        .lean(),
    ),
    safeList(
      Order.find({ 'timeline.0': { $exists: true } })
        .sort({ updatedAt: -1 })
        .limit(limit)
        .select('orderNumber timeline updatedAt')
        .lean(),
    ),
  ]);

  const workforceUsers = await safeList(
    PickerUser.find({ _id: { $in: pickerLogs.map((row) => row.userId).filter(Boolean) } })
      .select('name phone workforceRole uniqueId')
      .lean(),
  );
  const workforceById = new Map(workforceUsers.map((user) => [String(user._id), user]));

  const actors = await resolveActors([
    ...assignments.map((row) => row.adminId),
    ...warehouseAdj.map((row) => row.user),
  ]);
  const actorName = (id: unknown, fallback: string) => actors.get(actorIdOf(id))?.name || fallback;

  const events: FeedEvent[] = [];

  for (const refund of refunds) {
    events.push(
      feedEvent({
        id: `refund:${String(refund._id)}`,
        at: refund.requestedAt || refund.createdAt,
        user: refund.customerName || 'Customer',
        action: 'refund_initiated',
        module: 'orders',
        record: refund.orderNumber || String(refund._id),
        oldValue: '—',
        newValue: `${inr(refund.amount)} · ${refund.status || 'pending'}`,
        role: 'Customer',
        details: [refund.reasonText, refund.status].filter(Boolean).join(' · '),
      }),
    );
  }

  for (const order of cancelled) {
    events.push(
      feedEvent({
        id: `order:${String(order._id)}`,
        at: order.updatedAt,
        user: 'Customer',
        action: 'order_cancelled',
        module: 'orders',
        record: order.orderNumber || String(order._id),
        oldValue: 'Open',
        newValue: 'Cancelled',
        role: 'Customer',
        details: order.cancellationReason || 'Cancelled by customer',
      }),
    );
  }

  for (const assignment of assignments) {
    events.push(
      feedEvent({
        id: `assign:${String(assignment._id)}`,
        at: assignment.createdAt,
        user: actorName(assignment.adminId, 'System'),
        action: assignment.action === 'reassigned' || assignment.action === 'auto_reassigned' ? 'picker_reassigned' : 'picker_assigned',
        module: 'orders',
        record: assignment.orderId || String(assignment._id),
        oldValue: assignment.fromPickerName || '—',
        newValue: assignment.toPickerName || 'Unassigned',
        role: 'Admin',
        details: `${assignment.action || 'assigned'} · ${assignment.fromPickerName || 'none'} ? ${assignment.toPickerName || 'unassigned'}`,
      }),
    );
  }

  for (const adj of warehouseAdj) {
    const delta = Number(adj.change);
    const signed = Number.isFinite(delta) ? `${delta > 0 ? '+' : ''}${delta}` : '—';
    events.push(
      feedEvent({
        id: `wh-adj:${String(adj._id)}`,
        at: adj.timestamp || adj.createdAt,
        user: actorName(adj.user, String(adj.user || 'System')),
        action: 'stock_adjusted',
        module: 'inventory',
        record: adj.sku || adj.id || String(adj._id),
        oldValue: '—',
        newValue: `${signed} · ${adj.type || 'Adjustment'}`,
        role: 'Admin',
        details: [adj.productName, adj.reason, adj.type].filter(Boolean).join(' · '),
      }),
    );
  }

  for (const adj of darkstoreAdj) {
    events.push(
      feedEvent({
        id: `ds-adj:${String(adj._id)}`,
        at: adj.createdAt,
        user: adj.performed_by || 'System',
        action: `stock_${adj.action || 'adjusted'}`,
        module: 'inventory',
        record: adj.sku || adj.adjustment_id || String(adj._id),
        oldValue: adj.previous_stock == null ? '—' : String(adj.previous_stock),
        newValue: adj.new_stock == null ? String(adj.quantity ?? '—') : String(adj.new_stock),
        role: 'Picker',
        details: [adj.product_name, adj.reason, adj.action].filter(Boolean).join(' · '),
      }),
    );
  }

  for (const log of pickerLogs) {
    const person = workforceById.get(String(log.userId));
    const role: AuditRole = person?.workforceRole === 'rider' ? 'Rider' : 'Picker';
    const action = String(log.action || 'activity');
    const detail = detailsLine(log.details);
    const authAction = /login|logout|session/i.test(action);
    events.push(
      feedEvent({
        id: `workforce:${String(log._id)}`,
        at: log.createdAt,
        user: person?.name || person?.uniqueId || (role === 'Rider' ? 'Rider' : 'Picker'),
        action,
        module: authAction ? 'auth' : /stock|inventory|adjust|scan/i.test(action) ? 'inventory' : role === 'Rider' ? 'delivery' : 'orders',
        record: log.entityId || log.entityType || person?.uniqueId || String(log._id),
        oldValue: '—',
        newValue: detail || action,
        role,
        details: detail || action,
      }),
    );
  }

  const timelineEvents: FeedEvent[] = [];
  for (const order of recentOrders) {
    const steps = Array.isArray(order.timeline) ? [...order.timeline] : [];
    steps.sort((a, b) => new Date(String(a.timestamp || 0)).getTime() - new Date(String(b.timestamp || 0)).getTime());
    let previous = '—';
    for (const step of steps) {
      const status = String(step.status || 'update');
      if (status === 'cancelled') {
        previous = status;
        continue;
      }
      const actor = String(step.actor || '');
      const role = roleOfActor(actor);
      const note = String(step.note || '');
      timelineEvents.push(
        feedEvent({
          id: `tl:${String(order._id)}:${status}:${new Date(String(step.timestamp || 0)).getTime()}`,
          at: (step.timestamp as Date | string | undefined) || order.updatedAt,
          user: actor && !/^(customer|rider|picker|admin|system)$/i.test(actor) ? actor : role,
          action: status,
          module: role === 'Rider' ? 'delivery' : 'orders',
          record: order.orderNumber || String(order._id),
          oldValue: previous,
          newValue: status,
          role,
          details: note || `${previous} ? ${status}`,
        }),
      );
      previous = status;
    }
  }
  timelineEvents.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  events.push(...timelineEvents.slice(0, limit));

  return events;
}

export async function getAuditLog(id: string) {
  const log = await AuditLogModel.findById(id).lean();
  if (!log) throw AppError.notFound('Log', id);
  const actors = await resolveActors([(log as { userId?: unknown }).userId]);
  return transformAuditLog(log, actors);
}

export async function getAuditLogStats() {
  const today = startOfIstDay();

  const [totalEvents, todayEvents, criticalEvents, distinctUsers, topActionAgg, topModuleAgg] = await Promise.all([
    AuditLogModel.countDocuments(),
    AuditLogModel.countDocuments({ createdAt: { $gte: today } }),
    AuditLogModel.countDocuments({ severity: 'critical' }),
    AuditLogModel.distinct('userId'),
    AuditLogModel.aggregate([{ $group: { _id: '$action', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 1 }]),
    AuditLogModel.aggregate([{ $group: { _id: '$module', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 1 }]),
  ]);

  return {
    totalEvents,
    todayEvents,
    criticalEvents,
    uniqueUsers: distinctUsers.length,
    topAction: topActionAgg[0]?._id || 'N/A',
    topModule: topModuleAgg[0]?._id || 'N/A',
  };
}
