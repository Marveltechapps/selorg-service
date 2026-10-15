import type { Request, Response, NextFunction } from 'express';
import { Alert, ensureAlertIndexes } from '../shared/shared.models';
import { DashboardLoginUser } from './admin-login.model';
import { AdminDirectoryUser } from './admin-directory.model';
import { resolvePermissionsForRole } from './rbac.service';
import { hasGrant } from '../../config/rbac';
import { emitOpsUpdate } from '../../services/realtime.service';
import { recordAuditLog } from '../../services/audit.service';
import { sendTransactionalEmail } from '../../services/email.service';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import { getLiveExceptions, type LiveExceptionCase } from './analytics.service';
import { storeScope } from './analytics.controller';
import { parseOrThrow } from './worker-approval.service';
import {
  ESCALATION_TARGETS,
  RESOLUTION_CODES,
  acknowledgeExceptionSchema,
  assignExceptionSchema,
  escalateExceptionSchema,
  exceptionIdParamsSchema,
  resolveExceptionSchema,
} from './exception.validation';

const CLOSED = ['resolved', 'dismissed'];
const OPEN_GUARD = { status: { $nin: CLOSED } };

function actor(req: Request) {
  return { id: req.user?.userId || 'system', name: req.user?.name || req.user?.email || 'Admin' };
}

/** Active dashboard users who can work the Exception Centre (`exceptions.edit`). */
export async function exceptionOwners(): Promise<Array<{ id: string; name: string; email: string }>> {
  const users = (await DashboardLoginUser.find().select('name email role customRoleId').lean()) as Array<{
    _id: unknown;
    name?: string;
    email?: string;
    role?: string;
    customRoleId?: unknown;
  }>;
  const inactive = new Set(
    (await AdminDirectoryUser.find({ status: { $ne: 'active' } }).select('email').lean()).map((u) => String(u.email).toLowerCase()),
  );
  return users
    .filter((u) => !inactive.has(String(u.email).toLowerCase()))
    .filter((u) => hasGrant(resolvePermissionsForRole(String(u.role ?? ''), [], u.customRoleId ? String(u.customRoleId) : null), 'exceptions', 'edit'))
    .map((u) => ({ id: String(u._id), name: String(u.name || u.email), email: String(u.email ?? '') }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The case as the caller can see it; out-of-scope ids are indistinguishable from missing ones. */
async function findCase(req: Request): Promise<LiveExceptionCase> {
  const { id } = parseOrThrow(exceptionIdParamsSchema, req.params);
  const found = (await getLiveExceptions(await storeScope(req))).find((c) => c.id === id);
  if (!found) throw AppError.notFound('Exception', id);
  return found;
}

function assertOpen(kase: LiveExceptionCase): void {
  if (kase.category === 'Resolved') {
    throw AppError.conflict(`This exception was already resolved${kase.resolvedBy ? ` by ${kase.resolvedBy}` : ''}`);
  }
}

/** Detected order exceptions have no Alert yet; create the overlay that records admin actions. */
async function ensureOverlay(kase: LiveExceptionCase): Promise<void> {
  const tone = kase.status.tone;
  await ensureAlertIndexes();
  try {
    await Alert.updateOne(
      { id: kase.id },
      {
        $setOnInsert: {
          id: kase.id,
          type: kase.category === 'Delivery' ? 'delayed_delivery' : /sla/i.test(kase.type) ? 'sla_breach' : 'other',
          title: kase.type,
          description: `${kase.type} on ${kase.order}`,
          priority: tone === 'red' ? 'high' : tone === 'blue' ? 'low' : 'medium',
          status: 'open',
          source: { orderId: kase.order, zone: kase.store },
          timeline: [],
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

async function apply(
  req: Request,
  kase: LiveExceptionCase,
  guard: Record<string, unknown>,
  set: Record<string, unknown>,
  timeline: { status: string; note: string },
  raceMessage: string,
): Promise<void> {
  await ensureOverlay(kase);
  const now = new Date();
  const updated = await Alert.findOneAndUpdate(
    { id: kase.id, ...guard },
    { $set: { ...set, lastUpdatedAt: now }, $push: { timeline: { at: now, ...timeline, actor: actor(req).name } } },
    { new: true },
  ).lean();
  if (!updated) throw AppError.conflict(raceMessage);
}

function audit(req: Request, action: string, kase: LiveExceptionCase, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'exceptions',
    action,
    entityType: 'Exception',
    entityId: kase.id,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { order: kase.order, store: kase.store, type: kase.type, ...details },
  });
}

async function respond(req: Request, res: Response, id: string, message: string, event: Record<string, unknown>): Promise<void> {
  emitOpsUpdate('exceptions', { id, ...event });
  emitOpsUpdate('alerts', { id });
  const fresh = (await getLiveExceptions(await storeScope(req))).find((c) => c.id === id);
  res.json({ success: true, data: fresh ?? null, message });
}

// ─── GET /admin/analytics/live-exceptions/owners ─────────────────────────────

export async function listExceptionOwners(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const owners = await exceptionOwners();
    res.json({ success: true, data: owners.map(({ id, name }) => ({ id, name })) });
  } catch (err) {
    next(err);
  }
}

// ─── POST /admin/analytics/live-exceptions/:id/acknowledge ───────────────────

export async function acknowledgeException(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { note } = parseOrThrow(acknowledgeExceptionSchema, req.body ?? {});
    const kase = await findCase(req);
    assertOpen(kase);
    if (kase.acknowledgedAt) throw AppError.conflict(`Already acknowledged by ${kase.acknowledgedBy ?? 'someone'}`);
    const me = actor(req);
    const now = new Date();
    const set: Record<string, unknown> = { status: 'acknowledged', acknowledgedBy: me.name, acknowledgedAt: now };
    if (!kase.ownerId) Object.assign(set, { ownerId: me.id, ownerName: me.name, assignedAt: now });
    await apply(req, kase, { ...OPEN_GUARD, acknowledgedAt: null }, set, { status: 'acknowledged', note: note ? `Acknowledged: ${note}` : 'Acknowledged' }, 'Someone else acknowledged or resolved this exception just now. Refresh and try again.');
    await audit(req, 'exception_acknowledge', kase, { note: note ?? null, tookOwnership: !kase.ownerId });
    await respond(req, res, kase.id, `${kase.order} acknowledged`, { event: 'acknowledged' });
  } catch (err) {
    next(err);
  }
}

// ─── POST /admin/analytics/live-exceptions/:id/assign ────────────────────────

export async function assignException(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { ownerId } = parseOrThrow(assignExceptionSchema, req.body ?? {});
    const kase = await findCase(req);
    assertOpen(kase);
    const owner = (await exceptionOwners()).find((o) => o.id === ownerId);
    if (!owner) throw AppError.badRequest('That user is not an active Exception Centre user');
    if (kase.ownerId === owner.id) throw AppError.conflict(`Already owned by ${owner.name}`);
    const me = actor(req);
    const now = new Date();
    const claimsUnacknowledged = owner.id === me.id && !kase.acknowledgedAt;
    const set: Record<string, unknown> = { ownerId: owner.id, ownerName: owner.name, assignedAt: now };
    if (claimsUnacknowledged) Object.assign(set, { status: 'acknowledged', acknowledgedBy: me.name, acknowledgedAt: now });
    const previous = kase.owner && kase.owner !== 'Unassigned' ? ` (was ${kase.owner})` : '';
    await apply(
      req,
      kase,
      claimsUnacknowledged ? { ...OPEN_GUARD, acknowledgedAt: null } : OPEN_GUARD,
      set,
      {
        status: claimsUnacknowledged ? 'acknowledged' : 'assigned',
        note: claimsUnacknowledged ? `Acknowledged and taken by ${owner.name}${previous}` : `Assigned to ${owner.name}${previous}`,
      },
      'Someone else acknowledged or resolved this exception just now. Refresh and try again.',
    );
    await audit(req, 'exception_assign', kase, { from: kase.owner, to: owner.name, ownerId: owner.id, acknowledged: claimsUnacknowledged });
    if (owner.email && owner.id !== me.id) {
      sendTransactionalEmail({
        to: owner.email,
        subject: `Exception on ${kase.order} assigned to you`,
        text: `Hi ${owner.name},\n\n${me.name} assigned an exception to you in the Exception Centre.\n\nOrder: ${kase.order}\nStore: ${kase.store}\nIssue: ${kase.type} (${kase.status.label})\nRaised: ${kase.raisedAt}`,
      }).catch((e) => logger.warn('[exceptions] assignee email failed', { error: (e as Error)?.message }));
    }
    await respond(req, res, kase.id, `${kase.order} assigned to ${owner.name}`, {
      event: 'assigned',
      ownerId: owner.id,
      ownerName: owner.name,
      by: me.name,
      byId: me.id,
      order: kase.order,
    });
  } catch (err) {
    next(err);
  }
}

// ─── POST /admin/analytics/live-exceptions/:id/resolve ───────────────────────

export async function resolveException(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { resolution, note } = parseOrThrow(resolveExceptionSchema, req.body ?? {});
    const kase = await findCase(req);
    assertOpen(kase);
    const me = actor(req);
    await apply(req, kase, OPEN_GUARD, {
      status: 'resolved',
      resolvedBy: me.name,
      resolvedAt: new Date(),
      resolutionCode: resolution,
      resolutionNote: note,
    }, { status: 'resolved', note: `${RESOLUTION_CODES[resolution]}: ${note}` }, 'This exception was resolved by someone else just now.');
    await audit(req, 'exception_resolve', kase, { resolution, note, previousStatus: kase.status.label });
    await respond(req, res, kase.id, `${kase.order} resolved`, { event: 'resolved' });
  } catch (err) {
    next(err);
  }
}

// ─── POST /admin/analytics/live-exceptions/:id/escalate ──────────────────────

export async function escalateException(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { escalateTo, reason } = parseOrThrow(escalateExceptionSchema, req.body ?? {});
    const kase = await findCase(req);
    assertOpen(kase);
    const target = ESCALATION_TARGETS[escalateTo];
    if (kase.escalated && kase.escalatedTo === target) throw AppError.conflict(`Already escalated to ${target}`);
    const me = actor(req);
    await apply(req, kase, OPEN_GUARD, {
      escalatedTo: escalateTo,
      escalatedBy: me.name,
      escalatedAt: new Date(),
      escalationReason: reason,
      priority: 'critical',
    }, { status: 'escalated', note: `Escalated to ${target}: ${reason}` }, 'This exception was resolved just now. Refresh and try again.');
    await audit(req, 'exception_escalate', kase, { from: kase.escalatedTo, to: target, reason }, 'warning');
    await respond(req, res, kase.id, `${kase.order} escalated to ${target}`, { event: 'escalated', escalatedTo: target });
  } catch (err) {
    next(err);
  }
}
