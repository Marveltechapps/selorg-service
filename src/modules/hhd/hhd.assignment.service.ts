import crypto from 'crypto';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import {
  HHDOrder,
  HHDItem,
  HHDBag,
  HHDPhoto,
  HHDUser,
  HHDAssignOrder,
  HHDAssignmentLog,
  HHDAssignmentLock,
  ensureHhdAssignmentLockIndexes,
  IHHDOrder,
  ASSIGNMENT_STEP,
  deriveAssignmentStep,
  AssignmentOutcome,
} from './hhd.models';
import { ORDER_STATUS, ITEM_STATUS } from './hhd.constants';
import { Order } from '../orders/order.model';
import * as fulfillment from '../orders/fulfillment.service';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { effectiveHubKey, hubsMatch } from './hhd.claim';
import { getPickerAvailability, listEligibleHhdPickers } from './hhd.availability.service';

/**
 * HSD order assignment.
 *
 * The backend pushes pending pick tickets to eligible Pickers (on shift,
 * online, not on break) up to a per-Picker cap. Each assignment is a lease:
 * every owner action renews it, and once it lapses the sweeper takes the
 * order back and hands it to someone else. All state lives on the order
 * document, so expiry is independent of the device and of this process —
 * a restarted server picks up overdue leases on its first sweep.
 */

export const HSD_MAX_ACTIVE_ORDERS = Math.max(1, Number(process.env.HSD_MAX_ACTIVE_ORDERS || 10));
export const HSD_ASSIGNMENT_TTL_MINUTES = Math.max(1, Number(process.env.HSD_ASSIGNMENT_TTL_MINUTES || 20));
export const HSD_ASSIGNMENT_TTL_MS = HSD_ASSIGNMENT_TTL_MINUTES * 60_000;
const SWEEP_INTERVAL_MS = Math.max(5_000, Number(process.env.HSD_ASSIGNMENT_SWEEP_SECONDS || 30) * 1000);
const LOCK_LEASE_MS = 10_000;
/** How long a caller queues for a busy picker lock before answering ASSIGNMENT_BUSY. */
const LOCK_WAIT_MS = Number(process.env.HSD_ASSIGNMENT_LOCK_WAIT_MS) || 15_000;
const SWEEP_BATCH = 100;
const RECENTLY_EXPIRED_WINDOW_MS = 60 * 60_000;

export const ASSIGNMENT_CODE = {
  ASSIGNMENT_EXPIRED: 'ASSIGNMENT_EXPIRED',
  ORDER_CAP_REACHED: 'ORDER_CAP_REACHED',
  ORDER_ALREADY_ASSIGNED: 'ORDER_ALREADY_ASSIGNED',
  ANOTHER_ORDER_IN_PROGRESS: 'ANOTHER_ORDER_IN_PROGRESS',
  ASSIGNMENT_BUSY: 'ASSIGNMENT_BUSY',
} as const;

/** Statuses that hold a slot in the owner's queue and count against the cap. */
export const ACTIVE_ASSIGNMENT_STATUSES: string[] = [
  ORDER_STATUS.PENDING,
  ORDER_STATUS.RECEIVED,
  ORDER_STATUS.BAG_SCANNED,
  ORDER_STATUS.PICKING,
  ORDER_STATUS.PHOTO_VERIFIED,
  ORDER_STATUS.RACK_ASSIGNED,
];

/** Accepted and being worked; at most one per Picker. */
const IN_PROGRESS_STATUSES: string[] = ACTIVE_ASSIGNMENT_STATUSES.filter(
  (s) => s !== ORDER_STATUS.PENDING,
);

type AssignSource = 'auto' | 'manual' | 'admin';

function oid(id: string | mongoose.Types.ObjectId): mongoose.Types.ObjectId {
  return typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id;
}

function leaseUntil(now: Date): Date {
  return new Date(now.getTime() + HSD_ASSIGNMENT_TTL_MS);
}

function versionClause(version: number | undefined | null): Record<string, unknown> {
  const v = Number(version || 0);
  return v === 0 ? { assignmentVersion: { $in: [null, 0] } } : { assignmentVersion: v };
}

export function activeAssignmentFilter(hhdUserId: string): Record<string, unknown> {
  return { userId: oid(hhdUserId), status: { $in: ACTIVE_ASSIGNMENT_STATUSES } };
}

export function countActiveAssignments(hhdUserId: string): Promise<number> {
  return HHDOrder.countDocuments(activeAssignmentFilter(hhdUserId));
}

function unassignedPoolFilter(hubKey: string): Record<string, unknown> {
  const hubClause: Record<string, unknown>[] = [{ hubKey }];
  if (hubKey === DEFAULT_HUB_KEY) {
    hubClause.push({ hubKey: null }, { hubKey: { $exists: false } }, { hubKey: '' });
  }
  return {
    status: ORDER_STATUS.PENDING,
    $and: [{ $or: [{ userId: null }, { userId: { $exists: false } }] }, { $or: hubClause }],
  };
}

// ─── Realtime ────────────────────────────────────────────────────────────────

export type AssignmentEvent =
  | 'assignment:assigned'
  | 'assignment:expired'
  | 'assignment:released'
  | 'assignment:completed'
  | 'assignment:cancelled';

async function notifyPicker(
  hhdUserId: string,
  event: AssignmentEvent,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    const { emitToHhdUser } = await import('../../realtime/orderRealtime');
    emitToHhdUser(hhdUserId, event, payload);
  } catch (err) {
    logger.warn('[hsd-assign] realtime notify failed', { event, error: (err as Error).message });
  }
}

// ─── Per-picker lock ─────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Serialises cap-sensitive work for one Picker across processes. Acquire is a
 * single upsert that only matches an absent or lapsed lease; a live lease makes
 * the insert collide on the unique key.
 */
export async function withPickerLock<T>(hhdUserId: string, fn: () => Promise<T>): Promise<T> {
  const key = `picker:${hhdUserId}`;
  const holder = crypto.randomUUID();
  await ensureHhdAssignmentLockIndexes();
  let acquired = false;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!acquired && Date.now() < deadline) {
    try {
      await HHDAssignmentLock.findOneAndUpdate(
        { key, expiresAt: { $lte: new Date() } },
        { $set: { holder, expiresAt: new Date(Date.now() + LOCK_LEASE_MS) } },
        { upsert: true },
      );
      acquired = true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      await sleep(25 + Math.floor(Math.random() * 75));
    }
  }
  if (!acquired) {
    throw new AppError('Assignment is busy. Try again.', 503, ASSIGNMENT_CODE.ASSIGNMENT_BUSY);
  }
  try {
    return await fn();
  } finally {
    await HHDAssignmentLock.deleteOne({ key, holder }).catch(() => undefined);
  }
}

// ─── Assign ──────────────────────────────────────────────────────────────────

async function pickerName(hhdUserId: string | mongoose.Types.ObjectId | null | undefined): Promise<string | undefined> {
  if (!hhdUserId) return undefined;
  const u = await HHDUser.findById(hhdUserId).select('name').lean();
  return (u as { name?: string } | null)?.name;
}

/**
 * Give one pool order to one Picker. Eligibility and the cap are re-checked
 * under the Picker's lock; the order itself is claimed with a conditional
 * update, so two assigners can never both win the same order.
 */
export async function assignOrderToPicker(
  orderId: string,
  hhdUserId: string,
  opts: { source: AssignSource; adminId?: string; note?: string; previousUserId?: string | null },
): Promise<IHHDOrder> {
  return withPickerLock(hhdUserId, async () => {
    const availability = await getPickerAvailability(hhdUserId);
    if (!availability.eligible) {
      throw new AppError(availability.message || 'Picker is not available', 409, availability.code || 'PICKER_UNAVAILABLE');
    }

    const active = await countActiveAssignments(hhdUserId);
    if (active >= HSD_MAX_ACTIVE_ORDERS) {
      throw new AppError(
        `Picker already has ${active} active orders (limit ${HSD_MAX_ACTIVE_ORDERS}).`,
        409,
        ASSIGNMENT_CODE.ORDER_CAP_REACHED,
      );
    }

    const current = await HHDOrder.findOne({ orderId })
      .select('orderId hubKey status userId assignmentVersion targetTime slaDueAt assignmentHistory')
      .lean();
    if (!current) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    if (current.userId || current.status !== ORDER_STATUS.PENDING) {
      throw new AppError('This order is already assigned.', 409, ASSIGNMENT_CODE.ORDER_ALREADY_ASSIGNED);
    }
    if (current.hubKey && !hubsMatch(current.hubKey, availability.hubKey)) {
      throw new AppError('This order does not belong to this hub', 403, 'WRONG_HUB');
    }
    await fulfillment.assertCustomerOrderPickable(orderId);

    const now = new Date();
    const version = Number(current.assignmentVersion || 0) + 1;
    const set: Record<string, unknown> = {
      userId: oid(hhdUserId),
      hubKey: current.hubKey || availability.hubKey,
      assignedAt: now,
      acceptedAt: null,
      lastActivityAt: now,
      assignmentExpiresAt: leaseUntil(now),
      assignmentVersion: version,
      currentStep: ASSIGNMENT_STEP.ASSIGNED,
    };
    if (!current.slaDueAt && current.targetTime) {
      set.slaDueAt = new Date(now.getTime() + Number(current.targetTime) * 60_000);
    }
    const historyEntry = {
      version,
      userId: oid(hhdUserId),
      source: opts.source,
      assignedAt: now,
      endedAt: null,
      outcome: 'active',
      endedAtStep: null,
    };
    const update = Array.isArray(current.assignmentHistory)
      ? { $set: set, $push: { assignmentHistory: historyEntry } }
      : { $set: { ...set, assignmentHistory: [historyEntry] } };

    const assigned = await HHDOrder.findOneAndUpdate(
      {
        orderId,
        status: ORDER_STATUS.PENDING,
        $and: [{ $or: [{ userId: null }, { userId: { $exists: false } }] }, versionClause(current.assignmentVersion)],
      },
      update,
      { new: true },
    );
    if (!assigned) {
      throw new AppError('This order is already assigned.', 409, ASSIGNMENT_CODE.ORDER_ALREADY_ASSIGNED);
    }

    const reassigned = Boolean(opts.previousUserId) || (current.assignmentHistory?.length ?? 0) > 0;
    const action =
      opts.source === 'auto'
        ? reassigned ? 'auto_reassigned' : 'auto_assigned'
        : reassigned ? 'reassigned' : 'assigned';
    const lastHolder = opts.previousUserId
      ?? (current.assignmentHistory?.length
        ? String(current.assignmentHistory[current.assignmentHistory.length - 1].userId)
        : null);
    await HHDAssignmentLog.create({
      orderId,
      hubKey: assigned.hubKey || undefined,
      action,
      fromPickerId: lastHolder ? oid(lastHolder) : null,
      fromPickerName: await pickerName(lastHolder),
      toPickerId: oid(hhdUserId),
      toPickerName: await pickerName(hhdUserId),
      adminId: opts.adminId,
      note: opts.note,
    }).catch((err) => logger.warn('[hsd-assign] log write failed', { error: (err as Error).message }));

    void notifyPicker(hhdUserId, 'assignment:assigned', {
      orderId,
      assignmentExpiresAt: assigned.assignmentExpiresAt,
    });
    logger.info('[hsd-assign] assigned', { orderId, hhdUserId, source: opts.source, version });
    return assigned;
  });
}

/** Pool orders whose customer order still exists and is not cancelled, oldest first. */
async function pickablePoolOrders(hubKey: string, limit: number) {
  const rows = await HHDOrder.find(unassignedPoolFilter(hubKey))
    .sort({ createdAt: 1 })
    .limit(limit)
    .select('orderId hubKey assignmentHistory')
    .lean();
  if (!rows.length) return [];
  const customers = await Order.find({ orderNumber: { $in: rows.map((r) => r.orderId) } })
    .select('orderNumber status')
    .lean();
  const open = new Set(
    customers.filter((c) => c.status !== 'cancelled').map((c) => String(c.orderNumber)),
  );
  return rows.filter((r) => open.has(r.orderId));
}

/** Pickers whose lease on this order lapsed recently — reassignment goes elsewhere first. */
function recentlyExpiredHolders(
  history: Array<{ userId: unknown; outcome?: string; endedAt?: Date | null }> | undefined,
  now: Date,
): Set<string> {
  const cutoff = now.getTime() - HSD_ASSIGNMENT_TTL_MS;
  return new Set(
    (history || [])
      .filter((h) => h.outcome === 'expired' && h.endedAt && new Date(h.endedAt).getTime() >= cutoff)
      .map((h) => String(h.userId)),
  );
}

/**
 * Fill eligible Pickers' queues from the pool. Least-loaded Picker first,
 * oldest order first. Safe to run concurrently from several triggers or
 * processes: every individual assignment is atomic and cap-checked.
 */
export async function runAssignmentCycle(opts: { hubKey?: string | null } = {}): Promise<number> {
  const now = new Date();
  const pickers = await listEligibleHhdPickers(opts.hubKey ?? null, now);
  if (!pickers.length) return 0;

  const byHub = new Map<string, typeof pickers>();
  for (const p of pickers) {
    const key = p.hubKey.toLowerCase();
    byHub.set(key, [...(byHub.get(key) || []), p]);
  }

  let assignedTotal = 0;
  for (const group of byHub.values()) {
    const hubKey = group[0].hubKey;
    const counts = new Map<string, number>();
    const agg = await HHDOrder.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
      { $match: { userId: { $in: group.map((p) => oid(p.hhdUserId)) }, status: { $in: ACTIVE_ASSIGNMENT_STATUSES } } },
      { $group: { _id: '$userId', n: { $sum: 1 } } },
    ]);
    for (const p of group) counts.set(p.hhdUserId, 0);
    for (const row of agg) counts.set(String(row._id), row.n);

    const capacity = group.reduce((sum, p) => sum + Math.max(0, HSD_MAX_ACTIVE_ORDERS - (counts.get(p.hhdUserId) || 0)), 0);
    if (capacity <= 0) continue;

    const orders = await pickablePoolOrders(hubKey, Math.min(500, capacity * 2));
    const unavailable = new Set<string>();
    for (const order of orders) {
      const excluded = recentlyExpiredHolders(order.assignmentHistory, now);
      const candidates = group
        .filter((p) => !unavailable.has(p.hhdUserId) && !excluded.has(p.hhdUserId))
        .filter((p) => (counts.get(p.hhdUserId) || 0) < HSD_MAX_ACTIVE_ORDERS)
        .sort((a, b) => (counts.get(a.hhdUserId) || 0) - (counts.get(b.hhdUserId) || 0));
      if (!candidates.length) {
        if (group.every((p) => unavailable.has(p.hhdUserId) || (counts.get(p.hhdUserId) || 0) >= HSD_MAX_ACTIVE_ORDERS)) break;
        continue;
      }

      for (const candidate of candidates) {
        try {
          await assignOrderToPicker(order.orderId, candidate.hhdUserId, { source: 'auto' });
          counts.set(candidate.hhdUserId, (counts.get(candidate.hhdUserId) || 0) + 1);
          assignedTotal += 1;
          break;
        } catch (err) {
          const code = (err as AppError).code;
          if (code === ASSIGNMENT_CODE.ORDER_CAP_REACHED) {
            counts.set(candidate.hhdUserId, HSD_MAX_ACTIVE_ORDERS);
            continue;
          }
          if (code === ASSIGNMENT_CODE.ORDER_ALREADY_ASSIGNED || code === 'ORDER_NOT_FOUND' || code === 'ORDER_CANCELLED' || code === 'WRONG_HUB') {
            break;
          }
          if (code === ASSIGNMENT_CODE.ASSIGNMENT_BUSY) continue;
          // Eligibility changed since the batch query (went offline, shift ended).
          unavailable.add(candidate.hhdUserId);
          logger.info('[hsd-assign] candidate skipped', { hhdUserId: candidate.hhdUserId, code });
        }
      }
    }
  }
  return assignedTotal;
}

let pendingHubs = new Set<string>();
let cycleScheduled = false;

/** Coalesced, non-blocking assignment trigger (new ticket, freed capacity, shift start). */
export function requestAssignment(hubKey?: string | null): void {
  pendingHubs.add(hubKey ? effectiveHubKey(hubKey) : '*');
  if (cycleScheduled) return;
  cycleScheduled = true;
  setImmediate(async () => {
    cycleScheduled = false;
    const hubs = pendingHubs;
    pendingHubs = new Set();
    try {
      if (hubs.has('*')) {
        await runAssignmentCycle();
      } else {
        for (const hub of hubs) await runAssignmentCycle({ hubKey: hub });
      }
    } catch (err) {
      logger.error('[hsd-assign] cycle failed', { error: (err as Error).message });
    }
  });
}

// ─── End an assignment ───────────────────────────────────────────────────────

type AssignmentSnapshot = Pick<
  IHHDOrder,
  'orderId' | 'userId' | 'assignmentVersion' | 'hubKey' | 'status' | 'pickCompletedAt' | 'rackLocation'
> & { _id: unknown };

async function ensureHistoryArray(orderId: string): Promise<void> {
  await HHDOrder.updateOne(
    { orderId, assignmentHistory: { $exists: false } },
    { $set: { assignmentHistory: [] } },
  );
}

/**
 * Take an order back from its holder and return it to the pool with its scan
 * progress cleared (the next Picker starts from Accept). Fenced on holder and
 * assignment version, so it cannot undo a newer assignment.
 */
async function endAssignment(
  order: AssignmentSnapshot,
  outcome: Extract<AssignmentOutcome, 'expired' | 'released' | 'reassigned'>,
  opts: { now: Date; requireLapsed?: boolean; adminId?: string; note?: string },
): Promise<boolean> {
  if (!order.userId) return false;
  const holder = String(order.userId);
  const version = Number(order.assignmentVersion || 0);
  const step = deriveAssignmentStep(order);
  await ensureHistoryArray(order.orderId);

  const filter: Record<string, unknown> = {
    _id: order._id,
    userId: oid(holder),
    status: outcome === 'released' ? ORDER_STATUS.PENDING : { $in: ACTIVE_ASSIGNMENT_STATUSES },
    ...versionClause(version),
  };
  if (opts.requireLapsed) filter.assignmentExpiresAt = { $lte: opts.now };

  const ended = await HHDOrder.findOneAndUpdate(
    filter,
    {
      $set: {
        userId: null,
        status: ORDER_STATUS.PENDING,
        currentStep: null,
        assignedAt: null,
        acceptedAt: null,
        startedAt: null,
        pickCompletedAt: null,
        lastActivityAt: null,
        assignmentExpiresAt: null,
        'assignmentHistory.$[h].outcome': outcome,
        'assignmentHistory.$[h].endedAt': opts.now,
        'assignmentHistory.$[h].endedAtStep': step,
      },
      $unset: { bagId: 1 },
      $inc: { reassignCount: outcome === 'released' ? 0 : 1 },
    },
    { new: true, arrayFilters: [{ 'h.version': version, 'h.outcome': 'active' }] },
  );
  if (!ended) return false;

  if (step && step !== ASSIGNMENT_STEP.ASSIGNED) {
    await Promise.all([
      HHDItem.updateMany(
        { orderId: order.orderId },
        { $set: { scannedQuantity: 0, status: ITEM_STATUS.PENDING }, $unset: { substituteItemCode: 1, scannedAt: 1 } },
      ),
      HHDBag.deleteMany({ orderId: order.orderId }),
      HHDPhoto.updateMany({ orderId: order.orderId }, { $set: { verified: false } }),
      HHDAssignOrder.deleteOne({ orderId: order.orderId, handedOver: { $ne: true } }),
    ]);
  }

  await HHDAssignmentLog.create({
    orderId: order.orderId,
    hubKey: order.hubKey || undefined,
    action: 'unassigned',
    fromPickerId: oid(holder),
    fromPickerName: await pickerName(holder),
    adminId: opts.adminId,
    note:
      opts.note ||
      (outcome === 'expired'
        ? `Assignment expired after ${HSD_ASSIGNMENT_TTL_MINUTES} min without progress (step: ${step ?? 'n/a'})`
        : outcome === 'released'
          ? 'Released: picker ended shift before accepting'
          : 'Reassigned by admin'),
  }).catch(() => undefined);

  const event: AssignmentEvent = outcome === 'released' ? 'assignment:released' : 'assignment:expired';
  void notifyPicker(holder, event, { orderId: order.orderId, reason: outcome });
  logger.info('[hsd-assign] assignment ended', { orderId: order.orderId, holder, outcome, step });
  return true;
}

const SNAPSHOT_FIELDS = '_id orderId userId assignmentVersion hubKey status pickCompletedAt rackLocation';

/**
 * Expire every lease that has lapsed and reassign the freed orders. Leases
 * missing on orders assigned before this existed are started now instead of
 * expiring them retroactively.
 */
export async function sweepExpiredAssignments(
  opts: { hhdUserId?: string; now?: Date; reassign?: boolean } = {},
): Promise<{ expired: string[] }> {
  const now = opts.now ?? new Date();
  const scope: Record<string, unknown> = opts.hhdUserId
    ? { userId: oid(opts.hhdUserId) }
    : { userId: { $ne: null } };

  await HHDOrder.updateMany(
    { ...scope, status: { $in: ACTIVE_ASSIGNMENT_STATUSES }, assignmentExpiresAt: null },
    { $set: { assignmentExpiresAt: leaseUntil(now), lastActivityAt: now } },
  );

  const stale = (await HHDOrder.find({
    ...scope,
    status: { $in: ACTIVE_ASSIGNMENT_STATUSES },
    assignmentExpiresAt: { $lte: now },
  })
    .select(SNAPSHOT_FIELDS)
    .limit(SWEEP_BATCH)
    .lean()) as unknown as AssignmentSnapshot[];

  const expired: string[] = [];
  const hubs = new Set<string>();
  for (const order of stale) {
    if (await endAssignment(order, 'expired', { now, requireLapsed: true })) {
      expired.push(order.orderId);
      hubs.add(effectiveHubKey(order.hubKey));
    }
  }
  if (opts.reassign !== false) {
    for (const hub of hubs) await runAssignmentCycle({ hubKey: hub });
  }
  return { expired };
}

// ─── Owner actions ───────────────────────────────────────────────────────────

function expiredError(): AppError {
  return new AppError(
    `This order expired after ${HSD_ASSIGNMENT_TTL_MINUTES} minutes without progress and was reassigned.`,
    409,
    ASSIGNMENT_CODE.ASSIGNMENT_EXPIRED,
  );
}

function hadExpiredAssignment(order: Pick<IHHDOrder, 'assignmentHistory'>, hhdUserId: string): boolean {
  return (order.assignmentHistory || []).some(
    (h) => String(h.userId) === hhdUserId && (h.outcome === 'expired' || h.outcome === 'reassigned'),
  );
}

/**
 * Gate for every owner action on an order. Renews the lease atomically — the
 * renewal only matches while the caller still holds a live assignment — so a
 * Picker whose order expired or moved on is refused before anything is
 * written. Orders the caller finished are returned untouched so replays stay
 * idempotent. `read` checks without renewing.
 */
export async function touchAssignment(
  orderId: string,
  hhdUserId: string,
  opts: { read?: boolean } = {},
): Promise<IHHDOrder> {
  const now = new Date();
  if (!opts.read) {
    const renewed = await HHDOrder.findOneAndUpdate(
      {
        orderId,
        userId: oid(hhdUserId),
        status: { $in: ACTIVE_ASSIGNMENT_STATUSES },
        $or: [{ assignmentExpiresAt: null }, { assignmentExpiresAt: { $gt: now } }],
      },
      { $set: { lastActivityAt: now, assignmentExpiresAt: leaseUntil(now) } },
      { new: true },
    );
    if (renewed) return renewed;
  }

  const order = await HHDOrder.findOne({ orderId });
  if (!order) throw new AppError(`Order not found with id of ${orderId}`, 404, 'ORDER_NOT_FOUND');

  const owner = order.userId ? String(order.userId) : null;
  if (owner === hhdUserId) {
    const lapsed =
      ACTIVE_ASSIGNMENT_STATUSES.includes(order.status) &&
      order.assignmentExpiresAt != null &&
      order.assignmentExpiresAt.getTime() <= now.getTime();
    if (lapsed) {
      // The sweeper has not reached it yet; expire it now rather than let the
      // stale holder keep working.
      await endAssignment(order as unknown as AssignmentSnapshot, 'expired', { now, requireLapsed: true });
      requestAssignment(order.hubKey);
      throw expiredError();
    }
    return order;
  }
  if (hadExpiredAssignment(order, hhdUserId)) throw expiredError();
  throw new AppError('This order is assigned to another operator.', 403, 'ACCESS_DENIED');
}

async function assertNoOtherOrderInProgress(hhdUserId: string, orderId: string): Promise<void> {
  const other = await HHDOrder.findOne({
    userId: oid(hhdUserId),
    status: { $in: IN_PROGRESS_STATUSES },
    orderId: { $ne: orderId },
  })
    .select('orderId')
    .lean();
  if (other) {
    throw new AppError(
      `Finish order ${other.orderId} before starting another.`,
      409,
      ASSIGNMENT_CODE.ANOTHER_ORDER_IN_PROGRESS,
      { orderId: other.orderId },
    );
  }
}

/**
 * Accept/Start: assigned → received. Pool orders (legacy manual accept) are
 * assigned first through the same cap/eligibility path. Idempotent for an
 * order the caller already started.
 */
export async function acceptAssignment(orderId: string, hhdUserId: string): Promise<IHHDOrder> {
  if (!orderId) throw new AppError('Order id is required', 400, 'VALIDATION_ERROR');
  await fulfillment.assertCustomerOrderPickable(orderId);

  const existing = await HHDOrder.findOne({ orderId }).select('userId status').lean();
  if (!existing) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  if (!existing.userId && existing.status === ORDER_STATUS.PENDING) {
    await assignOrderToPicker(orderId, hhdUserId, { source: 'manual' });
  }

  return withPickerLock(hhdUserId, async () => {
    const order = await touchAssignment(orderId, hhdUserId);
    if (order.status !== ORDER_STATUS.PENDING) return order;

    await assertNoOtherOrderInProgress(hhdUserId, orderId);
    const now = new Date();
    const accepted = await HHDOrder.findOneAndUpdate(
      { orderId, userId: oid(hhdUserId), status: ORDER_STATUS.PENDING, ...versionClause(order.assignmentVersion) },
      {
        $set: {
          status: ORDER_STATUS.RECEIVED,
          acceptedAt: now,
          currentStep: ASSIGNMENT_STEP.BAG_SCAN,
          lastActivityAt: now,
          assignmentExpiresAt: leaseUntil(now),
        },
      },
      { new: true },
    );
    if (!accepted) return touchAssignment(orderId, hhdUserId, { read: true });
    await fulfillment.markCustomerPicking(orderId);
    return accepted;
  });
}

/** Close the holder's lease once the rack scan has completed the order. */
export async function markAssignmentCompleted(orderId: string, hhdUserId: string): Promise<void> {
  const now = new Date();
  await ensureHistoryArray(orderId);
  const order = await HHDOrder.findOneAndUpdate(
    { orderId, userId: oid(hhdUserId) },
    {
      $set: {
        currentStep: ASSIGNMENT_STEP.COMPLETED,
        assignmentExpiresAt: null,
        lastActivityAt: now,
        'assignmentHistory.$[h].outcome': 'completed',
        'assignmentHistory.$[h].endedAt': now,
        'assignmentHistory.$[h].endedAtStep': ASSIGNMENT_STEP.COMPLETED,
      },
    },
    { new: true, arrayFilters: [{ 'h.userId': oid(hhdUserId), 'h.outcome': 'active' }] },
  );
  void notifyPicker(hhdUserId, 'assignment:completed', { orderId });
  requestAssignment(order?.hubKey);
}

/** Shift end: hand back orders the Picker never started. In-progress ones stay. */
export async function releaseUnstartedAssignments(hhdUserId: string): Promise<string[]> {
  const now = new Date();
  const rows = (await HHDOrder.find({ userId: oid(hhdUserId), status: ORDER_STATUS.PENDING })
    .select(SNAPSHOT_FIELDS)
    .lean()) as unknown as AssignmentSnapshot[];
  const released: string[] = [];
  const hubs = new Set<string>();
  for (const row of rows) {
    if (await endAssignment(row, 'released', { now })) {
      released.push(row.orderId);
      hubs.add(effectiveHubKey(row.hubKey));
    }
  }
  for (const hub of hubs) requestAssignment(hub);
  return released;
}

/** Admin move of an order to a specific Picker (cap and eligibility still apply). */
export async function adminAssignOrder(
  orderId: string,
  hhdUserId: string,
  opts: { adminId?: string; note?: string } = {},
): Promise<IHHDOrder> {
  const current = (await HHDOrder.findOne({ orderId }).select(SNAPSHOT_FIELDS).lean()) as unknown as AssignmentSnapshot | null;
  if (!current) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  const previous = current.userId ? String(current.userId) : null;
  if (previous === hhdUserId) return (await HHDOrder.findOne({ orderId })) as IHHDOrder;
  if (previous) {
    const ended = await endAssignment(current, 'reassigned', { now: new Date(), ...opts });
    if (!ended) throw new AppError('Order changed while reassigning. Retry.', 409, 'CONFLICT');
  }
  return assignOrderToPicker(orderId, hhdUserId, { source: 'admin', previousUserId: previous, ...opts });
}

/** Customer cancelled: the HSD ticket was deleted; tell its holder and refill. */
export async function onAssignedOrderRemoved(order: { orderId: string; userId?: unknown; hubKey?: string | null }): Promise<void> {
  if (order.userId) {
    void notifyPicker(String(order.userId), 'assignment:cancelled', { orderId: order.orderId });
  }
  requestAssignment(order.hubKey);
}

// ─── Queue ───────────────────────────────────────────────────────────────────

export interface PickerQueue {
  orders: IHHDOrder[];
  inProgressOrderId: string | null;
  activeCount: number;
  recentlyExpired: Array<{ orderId: string; expiredAt: Date; step: string | null }>;
}

/**
 * The caller's live queue straight from the database: lapsed leases are
 * expired first and cancelled tickets dropped, so what the device renders is
 * what the backend will accept actions on.
 */
export async function getPickerQueue(hhdUserId: string): Promise<PickerQueue> {
  await sweepExpiredAssignments({ hhdUserId });

  let orders = await HHDOrder.find(activeAssignmentFilter(hhdUserId));
  if (orders.length) {
    const cancelled = await Order.find({
      orderNumber: { $in: orders.map((o) => o.orderId) },
      status: 'cancelled',
    })
      .select('orderNumber')
      .lean();
    if (cancelled.length) {
      const ids = cancelled.map((c) => String(c.orderNumber));
      await HHDItem.deleteMany({ orderId: { $in: ids } });
      await HHDOrder.deleteMany({ orderId: { $in: ids }, status: { $nin: [ORDER_STATUS.COMPLETED, ORDER_STATUS.HANDED_OFF] } });
      orders = orders.filter((o) => !ids.includes(o.orderId));
    }
  }

  orders.sort((a, b) => {
    const aStarted = a.status !== ORDER_STATUS.PENDING ? 0 : 1;
    const bStarted = b.status !== ORDER_STATUS.PENDING ? 0 : 1;
    if (aStarted !== bStarted) return aStarted - bStarted;
    return new Date(a.assignedAt || a.createdAt).getTime() - new Date(b.assignedAt || b.createdAt).getTime();
  });

  const since = new Date(Date.now() - RECENTLY_EXPIRED_WINDOW_MS);
  const lost = await HHDOrder.find({
    assignmentHistory: {
      $elemMatch: { userId: oid(hhdUserId), outcome: 'expired', endedAt: { $gte: since } },
    },
  })
    .select('orderId assignmentHistory')
    .limit(20)
    .lean();
  const recentlyExpired = lost
    .map((o) => {
      const entry = [...(o.assignmentHistory || [])]
        .reverse()
        .find((h) => String(h.userId) === hhdUserId && h.outcome === 'expired');
      return entry?.endedAt
        ? { orderId: o.orderId, expiredAt: entry.endedAt, step: (entry.endedAtStep ?? null) as string | null }
        : null;
    })
    .filter((x): x is { orderId: string; expiredAt: Date; step: string | null } => !!x);

  const inProgress = orders.find((o) => o.status !== ORDER_STATUS.PENDING);
  return {
    orders,
    inProgressOrderId: inProgress?.orderId ?? null,
    activeCount: orders.length,
    recentlyExpired,
  };
}

// ─── Sweeper ─────────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null;
let running = false;

/** One tick: expire lapsed leases, then top up queues from the pool. */
export async function assignmentSweepTick(): Promise<void> {
  await sweepExpiredAssignments();
  await runAssignmentCycle();
}

export function startAssignmentSweeper(): void {
  if (timer) return;
  const tick = () => {
    if (running) return;
    running = true;
    assignmentSweepTick()
      .catch((err) => logger.error('[hsd-assign] sweep failed', { error: (err as Error).message }))
      .finally(() => {
        running = false;
      });
  };
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref?.();
  // Catch up on leases that lapsed while the server was down.
  tick();
  logger.info(
    `[hsd-assign] sweeper started — every ${SWEEP_INTERVAL_MS / 1000}s, lease ${HSD_ASSIGNMENT_TTL_MINUTES} min, cap ${HSD_MAX_ACTIVE_ORDERS}`,
  );
}

export function stopAssignmentSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
