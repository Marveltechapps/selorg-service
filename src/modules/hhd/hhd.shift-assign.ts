import mongoose from 'mongoose';
import { DarkStore } from '../store/dark-store.model';
import { PickerShiftAssignment, PickerUser, PickerWorkLocation } from '../picker/picker.models';
import { HHDAssignmentLog, HHDOrder, HHDUser } from './hhd.models';
import { emitHhdAssignmentEvent, notifyHhdOrderAssignment } from './hhd.notification.service';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';

const HUB_ALIAS_TTL_MS = 60_000;
const ON_SHIFT_TTL_MS = 15_000;
const hubAliasCache = new Map<string, { at: number; keys: string[] }>();

const ACTIVE_ASSIGNED = ['received', 'bag_scanned', 'picking', 'photo_verified', 'rack_assigned'];

export type OnShiftPicker = {
  hhdUserId: string;
  name: string;
  hubKeys: Set<string>;
  demo: boolean;
};

let onShiftCache: { at: number; pickers: OnShiftPicker[] } | null = null;

export function clearHhdShiftCache(): void {
  hubAliasCache.clear();
  onShiftCache = null;
}

function addAlias(set: Set<string>, value?: unknown): void {
  const text = String(value || '').trim().toLowerCase();
  if (text) set.add(text);
}

/** Store code, store id, and shift warehouse key for the same darkstore. */
export async function hubAliasSet(raw?: string | null): Promise<Set<string>> {
  const set = new Set<string>();
  const value = String(raw || '').trim();
  if (!value) return set;
  const cacheKey = value.toLowerCase();
  const hit = hubAliasCache.get(cacheKey);
  if (hit && Date.now() - hit.at < HUB_ALIAS_TTL_MS) return new Set(hit.keys);
  addAlias(set, value);
  try {
    const { resolveWarehouseKey, LEGACY_ADYAR_HUB_KEY } = await import('../picker/picker.hub');
    const { DEFAULT_HUB_KEY } = await import('../orders/fulfillment.service');
    const canonical = await resolveWarehouseKey(value, { fallbackToDefault: false });
    addAlias(set, canonical);
    if (canonical === DEFAULT_HUB_KEY || canonical === LEGACY_ADYAR_HUB_KEY) {
      addAlias(set, DEFAULT_HUB_KEY);
      addAlias(set, LEGACY_ADYAR_HUB_KEY);
    }
  } catch {
    // Alias lookup stays best-effort; the raw key is already in the set.
  }

  const idClause = mongoose.isValidObjectId(value) ? [{ _id: value }] : [];
  const store = await DarkStore.findOne({ $or: [{ code: value }, ...idClause] })
    .select('_id code name')
    .lean();
  if (store) {
    addAlias(set, store._id);
    addAlias(set, store.code);
    addAlias(set, store.name);
  }

  const locOr: Record<string, unknown>[] = [{ warehouseKey: value }];
  if (store) {
    locOr.push({ warehouseKey: String(store._id) }, { warehouseKey: store.code }, { name: store.name });
  }
  if (mongoose.isValidObjectId(value)) locOr.push({ _id: value });
  const locations = await PickerWorkLocation.find({ $or: locOr }).select('warehouseKey name').lean();
  for (const loc of locations) {
    addAlias(set, loc.warehouseKey);
    addAlias(set, loc.name);
  }
  hubAliasCache.set(cacheKey, { at: Date.now(), keys: [...set] });
  return set;
}

function hubsOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const key of a) {
    if (b.has(key)) return true;
  }
  return false;
}

export async function loadOnShiftPickers(): Promise<OnShiftPicker[]> {
  if (onShiftCache && Date.now() - onShiftCache.at < ON_SHIFT_TTL_MS) return onShiftCache.pickers;
  const pickers = await queryOnShiftPickers();
  onShiftCache = { at: Date.now(), pickers };
  return pickers;
}

async function queryOnShiftPickers(): Promise<OnShiftPicker[]> {
  const assignments = await PickerShiftAssignment.find({ status: 'STARTED' })
    .select('userId warehouseKey')
    .lean();
  if (!assignments.length) return [];

  const users = await PickerUser.find({
    _id: { $in: assignments.map((row) => row.userId) },
    isOnline: true,
    onBreak: { $ne: true },
    hhdUserId: { $ne: null },
    workforceRole: { $ne: 'rider' },
    status: { $in: ['ACTIVE', 'active'] },
  })
    .select('name hhdUserId currentLocationId isAppReviewDemo')
    .lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const hhdIds = users.map((user) => user.hhdUserId).filter(Boolean);
  const hhdUsers = hhdIds.length
    ? await HHDUser.find({ _id: { $in: hhdIds }, isActive: { $ne: false } }).select('_id').lean()
    : [];
  const activeHhd = new Set(hhdUsers.map((user) => String(user._id)));

  const pickers: OnShiftPicker[] = [];
  for (const assignment of assignments) {
    const user = byId.get(String(assignment.userId));
    if (!user?.hhdUserId || !activeHhd.has(String(user.hhdUserId))) continue;
    const hubKeys = await hubAliasSet(String(user.currentLocationId || assignment.warehouseKey || ''));
    pickers.push({
      hhdUserId: String(user.hhdUserId),
      name: String(user.name || 'Picker'),
      hubKeys,
      demo: (user as { isAppReviewDemo?: boolean }).isAppReviewDemo === true,
    });
  }
  return pickers;
}

async function leastBusy(pickers: OnShiftPicker[]): Promise<OnShiftPicker | null> {
  if (!pickers.length) return null;
  const ids = pickers.map((picker) => new mongoose.Types.ObjectId(picker.hhdUserId));
  const counts = await HHDOrder.aggregate([
    { $match: { userId: { $in: ids }, status: { $in: ACTIVE_ASSIGNED }, ...hsdBusinessDayClause() } },
    { $group: { _id: '$userId', count: { $sum: 1 } } },
  ]);
  const countMap = new Map(counts.map((row) => [String(row._id), Number(row.count) || 0]));
  return [...pickers].sort(
    (a, b) =>
      (countMap.get(a.hhdUserId) ?? 0) - (countMap.get(b.hhdUserId) ?? 0) ||
      a.name.localeCompare(b.name),
  )[0];
}

/** Pickers at this hub. A lone picker on another store must not receive the ticket. */
export function pickersMatchingHub(pickers: OnShiftPicker[], aliases: Set<string>): OnShiftPicker[] {
  if (!aliases.size) return pickers;
  return pickers.filter((picker) => hubsOverlap(picker.hubKeys, aliases));
}

/**
 * The picker who should receive this order in the HSD app.
 * Only a picker whose current hub matches the order store is eligible.
 */
export async function chooseOnShiftHhdPicker(orderHub?: string | null): Promise<OnShiftPicker | null> {
  const pickers = (await loadOnShiftPickers()).filter((picker) => !picker.demo);
  if (!pickers.length) return null;
  const aliases = await hubAliasSet(orderHub);
  return leastBusy(pickersMatchingHub(pickers, aliases));
}

export async function isHhdUserOnShift(hhdUserId: string): Promise<boolean> {
  const { isAppReviewHhdUser } = await import('./hhd.review-access');
  if (await isAppReviewHhdUser(hhdUserId)) return true;
  const pickers = await loadOnShiftPickers();
  return pickers.some((picker) => picker.hhdUserId === String(hhdUserId));
}

async function releaseTicket(
  row: { _id: unknown; orderId?: string; userId?: unknown; hubKey?: string | null },
  note: string,
  eventKind: 'expired' | 'released' = 'released',
): Promise<void> {
  const updated = await HHDOrder.findOneAndUpdate(
    { _id: row._id, status: { $in: ['pending', 'received'] }, userId: row.userId },
    { $set: { userId: null, status: 'pending', assignedAt: null } },
  );
  if (!updated || !row.userId) return;
  const orderId = String(row.orderId || updated.orderId);
  await HHDAssignmentLog.create({
    orderId,
    hubKey: row.hubKey,
    action: 'unassigned',
    fromPickerId: row.userId,
    note,
  });
  emitHhdAssignmentEvent(row.userId, eventKind, {
    orderId,
    reason: note,
    status: eventKind,
  });
}

/**
 * Yesterday's unstarted assignments are not live work. Put them back in the
 * pool; the pool only offers the current business day, so they stay off the device.
 */
export async function releaseStaleAssignedTickets(): Promise<void> {
  const stale = await HHDOrder.find({
    status: { $in: ['pending', 'received'] },
    userId: { $ne: null },
    isAppReviewDemo: { $ne: true },
    createdAt: { $lt: hsdBusinessDayStart() },
  })
    .select('orderId userId hubKey')
    .lean();
  for (const row of stale) {
    await releaseTicket(row, 'Released: previous business day', 'expired');
  }
}

/** Pending or just-received tickets held by someone who is not on shift go back to the pool. */
export async function releaseOffShiftPending(): Promise<void> {
  const pickers = await loadOnShiftPickers();
  const onShiftIds = pickers.map((picker) => new mongoose.Types.ObjectId(picker.hhdUserId));
  const held = await HHDOrder.find({
    status: { $in: ['pending', 'received'] },
    isAppReviewDemo: { $ne: true },
    userId: { $ne: null, $nin: onShiftIds },
  })
    .select('orderId userId hubKey')
    .lean();
  for (const row of held) {
    await releaseTicket(row, 'Released: picker is not on shift', 'released');
  }
}

export async function recentExpiredAssignments(hhdUserId: string): Promise<
  Array<{ orderId: string; expiredAt: string; step: string | null }>
> {
  const since = new Date(Date.now() - 12 * 60 * 60 * 1000);
  const rows = await HHDAssignmentLog.find({
    action: 'unassigned',
    fromPickerId: hhdUserId,
    createdAt: { $gte: since },
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .select('orderId createdAt')
    .lean();
  return rows.map((row) => ({
    orderId: String(row.orderId),
    expiredAt: new Date(row.createdAt).toISOString(),
    step: null,
  }));
}

let maintenanceRunning = false;
let maintenanceTimer: ReturnType<typeof setInterval> | null = null;

/** Release and auto-assign off the handheld poll. One run at a time. */
export async function runHhdQueueMaintenance(): Promise<void> {
  if (maintenanceRunning) return;
  maintenanceRunning = true;
  try {
    clearHhdShiftCache();
    await releaseStaleAssignedTickets();
    await releaseOffShiftPending();
    await assignOpenTicketsToShiftPickers();
  } catch (err) {
    logger.warn('[HHD] queue maintenance failed', { error: (err as Error).message });
  } finally {
    maintenanceRunning = false;
  }
}

export function notifyPickerShiftChanged(): void {
  clearHhdShiftCache();
  void runHhdQueueMaintenance();
}

export function startHhdQueueMaintenance(): void {
  if (maintenanceTimer) return;
  void runHhdQueueMaintenance();
  maintenanceTimer = setInterval(() => {
    void runHhdQueueMaintenance();
  }, 30_000);
  maintenanceTimer.unref?.();
}

/** Give unassigned tickets to the picker who is actually on shift. */
export async function assignOpenTicketsToShiftPickers(): Promise<void> {
  const open = await HHDOrder.find({
    status: { $in: ['pending', 'received'] },
    isAppReviewDemo: { $ne: true },
    $or: [{ userId: null }, { userId: { $exists: false } }],
    // Only tickets for the current business day are pushed to pickers.
    ...hsdBusinessDayClause(),
  });
  for (const order of open) {
    const picker = await chooseOnShiftHhdPicker(order.hubKey);
    if (!picker) continue;
    const updated = await HHDOrder.findOneAndUpdate(
      {
        _id: order._id,
        status: { $in: ['pending', 'received'] },
        $or: [{ userId: null }, { userId: { $exists: false } }],
      },
      {
        $set: {
          userId: new mongoose.Types.ObjectId(picker.hhdUserId),
          status: 'received',
          assignedAt: new Date(),
        },
      },
      { new: true },
    );
    if (!updated) continue;
    await HHDAssignmentLog.create({
      orderId: updated.orderId,
      hubKey: updated.hubKey,
      action: 'auto_assigned',
      toPickerId: new mongoose.Types.ObjectId(picker.hhdUserId),
      toPickerName: picker.name,
      note: 'Assigned to the picker who is on shift',
    });
    await notifyHhdOrderAssignment(updated.orderId, picker.hhdUserId);
    // Auto-assign skips the HSD Accept screen — open the hub rider offer now.
    const { openHubRiderOfferOnPickerAssigned } = await import('../orders/fulfillment.service');
    await openHubRiderOfferOnPickerAssigned(updated.orderId);
  }
}

// ─── Business-day eligibility ───────────────────────────────────────────────
// HSD pick tickets carry no delivery slot, so the business day is the IST
// calendar day. Tickets created shortly before midnight (configurable
// carry-over) still flow to the next day's pickers instead of being stranded.
const IST_OFFSET_MS = 330 * 60 * 1000;

function carryoverMinutes(): number {
  const n = Number(process.env.HSD_ORDER_CARRYOVER_MINUTES);
  return Number.isFinite(n) && n >= 0 ? n : 120;
}

/** Earliest ticket creation time that still belongs to today's HSD business day. */
export function hsdBusinessDayStart(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const istMidnightUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS;
  return new Date(istMidnightUtc - carryoverMinutes() * 60 * 1000);
}

/** Mongo clause limiting tickets to the current business day. */
export function hsdBusinessDayClause(now: Date = new Date()): Record<string, unknown> {
  return { createdAt: { $gte: hsdBusinessDayStart(now) } };
}

export function isHsdBusinessDayTicket(
  ticket: { createdAt?: Date | string | null; isAppReviewDemo?: boolean },
  now: Date = new Date(),
): boolean {
  if (ticket.isAppReviewDemo) return true;
  if (!ticket.createdAt) return true;
  return new Date(ticket.createdAt).getTime() >= hsdBusinessDayStart(now).getTime();
}

/** Customer-order statuses where the picker is finished. The handheld must not keep the ticket live. */
export const HSD_CUSTOMER_OFF_LIVE = ['cancelled', 'on-the-way', 'arrived', 'delivered'] as const;

export function isCustomerOrderOffHsdLive(status?: string | null): boolean {
  return (HSD_CUSTOMER_OFF_LIVE as readonly string[]).includes(String(status || ''));
}

// ─── Assignability (single source of truth for dashboard + HSD) ─────────────

/**
 * Rejects a manual assignment to a picker who is not checked in on an active
 * shift (online, not on break, HSD-linked). Same rule the HSD auto-assign uses.
 */
export async function assertHhdPickerAssignable(hhdUserId: string, name?: string): Promise<void> {
  if (await isHhdUserOnShift(hhdUserId)) return;
  throw new AppError(
    `${name || 'This picker'} is not available: they must be checked in on an active shift, online and not on a break.`,
    409,
    'PICKER_NOT_AVAILABLE',
  );
}

export type AssignablePicker = {
  _id: string;
  name: string;
  mobile: string;
  role: string;
  activeOrders: number;
  availability: 'on_shift';
};

/**
 * Pickers who can take an order at this hub right now: checked in on a
 * started shift, online, not on break, linked to a handheld — minus the
 * picker who already owns the order.
 */
export async function listAssignablePickers(
  hub: string | null | undefined,
  excludeHhdUserId?: string | null,
): Promise<AssignablePicker[]> {
  const onShift = await loadOnShiftPickers();
  const aliases = await hubAliasSet(hub);
  const exclude = excludeHhdUserId ? String(excludeHhdUserId) : null;
  const pool = onShift.filter(
    (p) => p.hhdUserId !== exclude && (!aliases.size || hubsOverlap(p.hubKeys, aliases)),
  );
  if (!pool.length) return [];

  const ids = pool.map((p) => new mongoose.Types.ObjectId(p.hhdUserId));
  const [hhdUsers, counts] = await Promise.all([
    HHDUser.find({ _id: { $in: ids } }).select('name mobile role').lean(),
    HHDOrder.aggregate([
      { $match: { userId: { $in: ids }, status: { $in: ACTIVE_ASSIGNED }, ...hsdBusinessDayClause() } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
    ]),
  ]);
  const userMap = new Map(hhdUsers.map((u) => [String(u._id), u as { name?: string; mobile?: string; role?: string }]));
  const countMap = new Map(counts.map((row) => [String(row._id), Number(row.count) || 0]));

  return pool
    .map((p) => {
      const u = userMap.get(p.hhdUserId);
      return {
        _id: p.hhdUserId,
        name: u?.name || p.name,
        mobile: u?.mobile || '',
        role: u?.role || 'picker',
        activeOrders: countMap.get(p.hhdUserId) ?? 0,
        availability: 'on_shift' as const,
      };
    })
    .sort((a, b) => a.activeOrders - b.activeOrders || a.name.localeCompare(b.name));
}
