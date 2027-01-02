import mongoose from 'mongoose';
import { PickerUser, PickerShift, PickerShiftAssignment, PickerWorkLocation, PickerActionLog, PickerNotification } from './picker.models';
import { PickerOnboardingApplication } from './picker.rider.models';
import { Order } from '../orders/order.model';
import { PickerBulkBatch } from './picker.rider.models';
import { AppError } from '../../utils/AppError';
import { pickerConfig } from './picker.config';
import { assessClockLocation } from './picker.location';
import {
  timeRangeDisplay, rupees, hubDateKey, hubDayStart, hubDayEnd, parseHubDate,
  dateDisplay, formatHhMm, relativeDateTimeDisplay, HUB_TIMEZONE,
} from './picker.format';
import { getCashInHand } from './picker.cash.service';
import { emitOpsUpdate, emitToPicker } from '../../services/realtime.service';
import { safeNotify } from '../admin-inbox/admin-inbox.service';
import { logger } from '../../utils/logger';
import { hubKeyAliases, LEGACY_ADYAR_HUB_KEY, resolveWarehouseKey } from './picker.hub';

/**
 * Shift booking and online presence (APIs 18–23).
 *
 * `PickerShift` is the slot catalogue and `PickerShiftAssignment` is a rider's
 * claim on one. Everything the rider app needs beyond the raw slot — whether the
 * caller has booked it, how many places are left, the formatted time and pay
 * lines — is derived here so the app renders without further computation.
 */

/** Refresh the linked HSD operator hub rooms after a STARTED/COMPLETED write. */
function refreshLinkedHhdHub(pickerId: string): void {
  void import('../../realtime/afterPickerShiftChange')
    .then((mod) => {
      mod.scheduleAfterPickerShiftChange(pickerId);
    })
    .catch((err) => {
      // Dynamic import failure is rare; log so a stale hub is not silent.
      void import('../../utils/logger')
        .then(({ logger }) => {
          logger.warn('[shift] scheduleAfterPickerShiftChange import failed', {
            pickerId,
            error: (err as Error).message,
          });
        })
        .catch(() => undefined);
    });
}

function notifyWorkforcePresence(pickerId: string, online: boolean): void {
  emitOpsUpdate('darkstore', { event: online ? 'workforce_online' : 'workforce_offline' });
  emitOpsUpdate('riders', { event: online ? 'workforce_online' : 'workforce_offline' });
  void PickerUser.findById(pickerId)
    .select('name workforceRole hhdUserId currentLocationId')
    .lean()
    .then((user) => {
      const row = user as { workforceRole?: string; hhdUserId?: unknown; name?: string; currentLocationId?: string } | null;
      const role = row?.workforceRole === 'rider' || (row?.workforceRole !== 'picker' && !row?.hhdUserId) ? 'rider' : 'picker';
      const label = role === 'picker' ? 'Picker' : 'Rider';
      const name = String(row?.name || '').trim() || `A ${label.toLowerCase()}`;
      safeNotify({
        eventType: online
          ? role === 'picker' ? 'PICKER_ONLINE' : 'RIDER_ONLINE'
          : role === 'picker' ? 'PICKER_OFFLINE' : 'RIDER_OFFLINE',
        sourceService: 'picker.shift',
        entityId: pickerId,
        storeId: String(row?.currentLocationId || ''),
        pickerName: role === 'picker' ? name : undefined,
        riderName: role === 'rider' ? name : undefined,
        message: `${name} is now ${online ? 'online' : 'offline'}.`,
      });
    })
    .catch(() => { /* presence notice is best-effort */ });
}

/** Minutes before a shift starts after which a booking can no longer be released. */
const CANCELLATION_CUTOFF_MINUTES = parseInt(process.env.PICKER_SHIFT_CANCEL_CUTOFF_MINUTES || '60', 10);
/** How early a booked picker may start before the scheduled start (0 = exactly at start). */
const START_EARLY_MINUTES = parseInt(process.env.PICKER_SHIFT_START_EARLY_MINUTES || '0', 10);
/** Days ahead (including today) returned when the app asks for upcoming slots. */
const UPCOMING_DAYS = parseInt(process.env.PICKER_SHIFT_HORIZON_DAYS || '7', 10);

export type ApiShiftStatus = 'open' | 'full' | 'closed' | 'started' | 'completed';
export type ShiftBookingState = 'available' | 'full' | 'booked' | 'started' | 'completed' | 'expired' | 'closed';

/**
 * The caller's own booking, from server time:
 * BOOKED (start not reached) → ACTIVE (start reached, awaiting check-in)
 * → STARTED (checked in) → COMPLETED. EXPIRED = ended without a check-in.
 */
export type PickerShiftStatus = 'BOOKED' | 'ACTIVE' | 'STARTED' | 'COMPLETED' | 'EXPIRED';

/** Socket event sent to `rider:{pickerId}` whenever a booking's status may have changed. */
export const SHIFT_STATUS_EVENT = 'shift:status';

export interface ShiftSlotDto {
  id: string;
  label: string;
  date: string;
  startTime: string;
  endTime: string;
  timeDisplay: string;
  payDisplay: string;
  basePayPerHour: number | null;
  hasIncentive: boolean;
  isSurge: boolean;
  capacity: number;
  bookedCount: number;
  remainingSlots: number;
  booked: boolean;
  /** Alias of `booked` for picker clients that treat `booked` as a count. */
  isBookedByMe: boolean;
  status: ApiShiftStatus;
  hubId: string | null;
  hubName: string | null;
  dateDisplay: string;
  endDisplay: string | null;
  startAt: string | null;
  endAt: string | null;
  durationMinutes: number | null;
  isOvernight: boolean;
  breakMinutes: number;
  workforceRole: 'picker' | 'rider' | null;
  bookingState: ShiftBookingState;
  /** Status of the caller's booking on this slot; null when not booked. */
  shiftStatus: PickerShiftStatus | null;
  myStatus: 'ASSIGNED' | 'STARTED' | 'COMPLETED' | null;
  myStartedAt: string | null;
  myStartedAtDisplay: string | null;
  startOpensAt: string | null;
  startOpensDisplay: string | null;
  canBook: boolean;
  canStart: boolean;
  serverNow: string;
  timezone: string;
}

/** The caller's own claim on a slot, as far as the slot card needs it. */
interface MyAssignment {
  status: 'ASSIGNED' | 'STARTED' | 'COMPLETED';
  startedAt?: Date | null;
}

/** `"₹120/hr + incentives"` / `"₹120/hr + surge"` — the `SlotCard` pay line. */
function payDisplay(basePay?: number | null, hasIncentive?: boolean, isSurge?: boolean): string {
  const base = basePay ? `${rupees(basePay)}/hr` : 'Pay as per hub rate';
  const suffixes: string[] = [];
  if (hasIncentive) suffixes.push('incentives');
  if (isSurge) suffixes.push('surge');
  return suffixes.length > 0 ? `${base} + ${suffixes.join(' + ')}` : base;
}

/** Maps the stored `SCREAMING_CASE` shift state plus capacity onto the API enum. */
function toApiShiftStatus(shiftStatus: string, bookedCount: number, capacity: number): ApiShiftStatus {
  switch (String(shiftStatus).toUpperCase()) {
    case 'ACTIVE': return 'started';
    case 'COMPLETED': return 'completed';
    case 'CANCELLED': return 'closed';
    default: return bookedCount >= capacity ? 'full' : 'open';
  }
}

/** Minutes-from-midnight for an `HH:mm` string; null when absent or malformed. */
function minutesOfDay(hhmm?: string | null): number | null {
  const match = hhmm ? /^(\d{1,2}):(\d{2})/.exec(String(hhmm)) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Absolute instant a shift starts, combining its date with `startTime`. */
function shiftStartAt(shift: { date?: Date | null; startTime?: string | null }): Date | null {
  const minutes = minutesOfDay(shift.startTime);
  if (minutes == null) return null;
  const base = hubDayStart(shift.date ? new Date(shift.date) : new Date());
  return new Date(base.getTime() + minutes * 60000);
}

/** Absolute start / end instants; an end at or before the start rolls into the next day. */
function shiftWindow(shift: { date?: Date | null; startTime?: string | null; endTime?: string | null }) {
  const startAt = shiftStartAt(shift);
  const startMin = minutesOfDay(shift.startTime);
  const endMin = minutesOfDay(shift.endTime);
  if (!startAt || startMin == null || endMin == null) {
    return { startAt, endAt: null as Date | null, durationMinutes: null as number | null, isOvernight: false };
  }
  const isOvernight = endMin <= startMin;
  const durationMinutes = isOvernight ? endMin + 1440 - startMin : endMin - startMin;
  return { startAt, endAt: new Date(startAt.getTime() + durationMinutes * 60000), durationMinutes, isOvernight };
}

type ShiftTimes = { date?: Date | null; startTime?: string | null; endTime?: string | null; name?: string };

/**
 * Plain fields of a slot. Populated / hydrated Mongoose documents keep their
 * fields behind getters, so spreading one yields no `startTime` / `endTime` and
 * the start window silently disappears.
 */
function plainShift<T>(shift: T): T {
  const doc = shift as unknown as { toObject?: () => T };
  return typeof doc?.toObject === 'function' ? doc.toObject() : shift;
}

/** When Start My Shift unlocks (start less the early allowance) and when the shift ends. */
export function shiftStartWindow(input: ShiftTimes, now: Date = new Date()) {
  const shift = plainShift(input);
  const { startAt, endAt } = shiftWindow({ ...shift, date: shift.date ? new Date(shift.date) : hubDayStart(now) });
  const opensAt = startAt ? new Date(startAt.getTime() - START_EARLY_MINUTES * 60000) : null;
  return { startAt, endAt, opensAt };
}

/** Rejects starting a shift before its start time (less the early allowance) or after it has ended. */
export function assertShiftStartWindow(input: ShiftTimes | null | undefined, now: Date = new Date()): void {
  if (!input) return;
  const shift = plainShift(input);
  const { endAt, opensAt } = shiftStartWindow(shift, now);
  if (!opensAt) {
    throw AppError.conflict('This shift has no valid start time. Please contact your hub manager.', 'SHIFT_TIME_INVALID');
  }
  if (now < opensAt) {
    throw new AppError(
      `${shift.name || 'This shift'} starts at ${formatHhMm(shift.startTime)}. You can start it from ${relativeDateTimeDisplay(opensAt, now)}.`,
      409,
      'SHIFT_NOT_STARTED_YET',
      { startOpensAt: opensAt.toISOString() },
    );
  }
  if (endAt && now >= endAt) {
    throw AppError.conflict('This shift has already ended.', 'SHIFT_ENDED');
  }
}

function bookingStateOf(
  shift: any,
  mine: MyAssignment | null,
  bookedCount: number,
  capacity: number,
  window: { startAt: Date | null; endAt: Date | null },
  nowMs: number,
): ShiftBookingState {
  if (mine?.status === 'STARTED') return 'started';
  if (mine?.status === 'COMPLETED') return 'completed';
  if (mine?.status === 'ASSIGNED') return window.endAt && nowMs >= window.endAt.getTime() ? 'expired' : 'booked';
  const status = String(shift.status).toUpperCase();
  if (status === 'CANCELLED' || status === 'COMPLETED') return 'closed';
  if (window.startAt && nowMs >= window.startAt.getTime()) return 'closed';
  return bookedCount >= capacity ? 'full' : 'available';
}

/**
 * Booking status from the stored assignment and the slot's absolute window.
 * Without a computable start instant a booking can never be considered ACTIVE.
 */
export function bookingShiftStatus(
  mine: { status?: string | null } | null | undefined,
  window: { startAt: Date | null; endAt: Date | null },
  nowMs: number,
): PickerShiftStatus | null {
  const status = String(mine?.status || '').toUpperCase();
  if (status === 'STARTED') return 'STARTED';
  if (status === 'COMPLETED') return 'COMPLETED';
  if (status !== 'ASSIGNED') return null;
  if (window.endAt && nowMs >= window.endAt.getTime()) return 'EXPIRED';
  if (window.startAt && nowMs >= window.startAt.getTime()) return 'ACTIVE';
  return 'BOOKED';
}

/** `bookingShiftStatus` for a populated assignment (`assignment.shiftId` is the slot). */
export function shiftStatusFor(assignment: any, now: Date = new Date()): PickerShiftStatus | null {
  const shift = assignment?.shiftId;
  if (!assignment || !shift || typeof shift !== 'object') return null;
  const { startAt, endAt } = shiftStartWindow(shift, now);
  return bookingShiftStatus(assignment, { startAt, endAt }, now.getTime());
}

type SlotLifecycle = 'SCHEDULED' | 'ACTIVE' | 'COMPLETED';

/**
 * Where a dated slot should be at `now`. Undated (legacy recurring) slots and
 * cancelled ones are not time-driven and return null.
 */
export function slotLifecycleStatus(input: any, now: Date = new Date()): { status: SlotLifecycle; startAt: Date; endAt: Date } | null {
  const shift = plainShift(input);
  if (!shift?.date || String(shift.status).toUpperCase() === 'CANCELLED') return null;
  const { startAt, endAt } = shiftWindow({ ...shift, date: new Date(shift.date) });
  if (!startAt || !endAt) return null;
  const nowMs = now.getTime();
  const status: SlotLifecycle = nowMs >= endAt.getTime() ? 'COMPLETED' : nowMs >= startAt.getTime() ? 'ACTIVE' : 'SCHEDULED';
  return { status, startAt, endAt };
}

function sameInstant(a: unknown, b: Date): boolean {
  return a instanceof Date || typeof a === 'string' ? new Date(a as any).getTime() === b.getTime() : false;
}

/**
 * Moves each slot to the lifecycle status its window implies at `now` and keeps
 * `startAt` / `endAt` in step with `date` + times. Every write is conditional on
 * the status that was read, so concurrent sweeps / reads / admin cancels never
 * clobber each other and a repeated call is a no-op. Mutates the given rows so
 * the caller's response matches what was persisted.
 */
export async function reconcileShiftLifecycle(shifts: any[], now: Date = new Date()): Promise<number> {
  const ops: any[] = [];
  const changed: any[] = [];
  for (const shift of shifts) {
    const target = slotLifecycleStatus(shift, now);
    if (!target) continue;
    const current = String(shift.status).toUpperCase();
    const timesStale = !sameInstant(shift.startAt, target.startAt) || !sameInstant(shift.endAt, target.endAt);
    if (current === target.status && !timesStale) continue;
    ops.push({
      updateOne: {
        filter: { _id: shift._id, status: shift.status },
        update: { $set: { status: target.status, startAt: target.startAt, endAt: target.endAt } },
      },
    });
    if (current !== target.status) changed.push(shift);
    shift.status = target.status;
    shift.startAt = target.startAt;
    shift.endAt = target.endAt;
  }
  if (ops.length === 0) return 0;
  await PickerShift.bulkWrite(ops, { ordered: false });
  if (changed.length > 0) {
    await notifyBookedPickers(changed);
    // Only STARTED holders can drive resolveOperatorHub. Slot COMPLETED alone
    // does not clear the hub (assignment stays STARTED until end/auto-checkout),
    // so skip ASSIGNED rows to avoid duplicate no-op refreshes.
    const completedIds = changed.filter((s) => String(s.status).toUpperCase() === 'COMPLETED').map((s) => s._id);
    if (completedIds.length > 0) {
      const holders = (await PickerShiftAssignment.find({
        shiftId: { $in: completedIds },
        status: 'STARTED',
      })
        .select('userId')
        .lean()) as Array<{ userId: mongoose.Types.ObjectId }>;
      const seen = new Set<string>();
      for (const h of holders) {
        const id = String(h.userId);
        if (seen.has(id)) continue;
        seen.add(id);
        refreshLinkedHhdHub(id);
      }
    }
  }
  return changed.length;
}

/** Tells every picker holding one of these slots to re-read their shift state. */
async function notifyBookedPickers(shifts: any[]): Promise<void> {
  const byId = new Map(shifts.map((s) => [String(s._id), s]));
  const holders = (await PickerShiftAssignment.find({
    shiftId: { $in: shifts.map((s) => s._id) },
    status: { $in: ['ASSIGNED', 'STARTED'] },
  }).select('userId shiftId').lean()) as Array<{ userId: mongoose.Types.ObjectId; shiftId: mongoose.Types.ObjectId }>;
  for (const h of holders) {
    const slot = byId.get(String(h.shiftId));
    emitToPicker(String(h.userId), SHIFT_STATUS_EVENT, { shiftId: String(h.shiftId), slotStatus: slot?.status ?? null });
  }
}

/**
 * Removes slots an admin deleted from every picker's view: the slots are
 * cancelled, bookings not yet started are released and their holders told to
 * re-read. Slots a picker is working (or has worked) are left to run out and
 * reported as `inProgress`. Already-cancelled slots in the filter only have
 * their leftover bookings released.
 */
// ─── Shift change notifications ─────────────────────────────────────────────
// Every admin create / edit / cancel reaches the picker as an in-app
// notification (type 'shift', which the app watches to refresh shift views at
// once) plus the realtime SHIFT_STATUS_EVENT.

export type ShiftChangeKind = 'created' | 'updated' | 'cancelled';

type ShiftLike = {
  _id: unknown;
  name?: string;
  date?: Date | string | null;
  startTime?: string | null;
  endTime?: string | null;
  warehouseKey?: string | null;
  workforceRole?: string | null;
};

function describeShift(shift: ShiftLike): string {
  const when = shift.date ? dateDisplay(new Date(shift.date)) : 'Recurring';
  return `${shift.name || 'Shift'} · ${when}, ${timeRangeDisplay(shift.startTime, shift.endTime, '')}`.replace(/, $/, '');
}

const SHIFT_COPY: Record<ShiftChangeKind, (desc: string, extra?: string) => { title: string; body: string }> = {
  created: (d) => ({ title: 'New shift available', body: `${d} is open for booking.` }),
  updated: (d, extra) => ({ title: 'Your shift was changed', body: `${d}${extra ? ` — ${extra}` : ''}. Check the new details.` }),
  cancelled: (d) => ({ title: 'Your shift was cancelled', body: `${d} has been cancelled by your manager. Book another slot if you need one.` }),
};

export async function notifyPickersOfShiftChange(
  userIds: Array<string | mongoose.Types.ObjectId>,
  shift: ShiftLike,
  kind: ShiftChangeKind,
  extra?: string,
): Promise<void> {
  const unique = [...new Set(userIds.map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!unique.length) return;
  const { title, body } = SHIFT_COPY[kind](describeShift(shift), extra);
  const shiftId = String(shift._id);
  try {
    await PickerNotification.insertMany(
      unique.map((id) => ({
        userId: new mongoose.Types.ObjectId(id),
        type: 'shift',
        title,
        body,
        data: { shiftId, change: kind },
        read: false,
      })),
    );
  } catch (err) {
    logger.warn('[shift] change notification failed', { shiftId, kind, error: (err as Error).message });
  }
  for (const id of unique) {
    emitToPicker(id, SHIFT_STATUS_EVENT, { shiftId, change: kind, ...(kind === 'cancelled' ? { shiftStatus: null, slotStatus: 'CANCELLED' } : {}) });
  }
}

/** Pickers holding a booking (booked or working) on these shifts. */
export async function shiftHolderIds(shiftIds: Array<string | mongoose.Types.ObjectId>): Promise<string[]> {
  if (!shiftIds.length) return [];
  const rows = (await PickerShiftAssignment.find({ shiftId: { $in: shiftIds }, status: { $in: ['ASSIGNED', 'STARTED'] } })
    .select('userId')
    .lean()) as Array<{ userId: mongoose.Types.ObjectId }>;
  return rows.map((r) => String(r.userId));
}

/** A newly created slot is relevant to active workers of the same role at the same hub. */
export async function announceNewShift(shift: ShiftLike): Promise<void> {
  const role = shift.workforceRole === 'rider' ? 'rider' : 'picker';
  const filter: Record<string, unknown> = {
    status: { $in: ['ACTIVE', 'active'] },
    ...(role === 'rider' ? { workforceRole: 'rider' } : { workforceRole: { $ne: 'rider' } }),
  };
  if (shift.warehouseKey) {
    const aliases = await hubKeyAliases(shift.warehouseKey);
    filter.currentLocationId = { $in: aliases };
  }
  const users = (await PickerUser.find(filter).select('_id').limit(1000).lean()) as Array<{ _id: mongoose.Types.ObjectId }>;
  await notifyPickersOfShiftChange(users.map((u) => u._id), shift, 'created');
}

export async function withdrawShiftSlots(
  filter: Record<string, unknown>,
): Promise<{ withdrawn: string[]; inProgress: string[] }> {
  const rows = (await PickerShift.find({ status: { $in: ['SCHEDULED', 'ACTIVE', 'CANCELLED'] }, ...filter })
    .select('_id')
    .lean()) as Array<{ _id: mongoose.Types.ObjectId }>;
  if (rows.length === 0) return { withdrawn: [], inProgress: [] };

  const ids = rows.map((r) => r._id);
  const working = new Set(
    (await PickerShiftAssignment.distinct('shiftId', { shiftId: { $in: ids }, status: { $in: ['STARTED', 'COMPLETED'] } })).map(String),
  );
  const free = ids.filter((id) => !working.has(String(id)));
  if (free.length > 0) {
    const holders = (await PickerShiftAssignment.find({ shiftId: { $in: free }, status: 'ASSIGNED' })
      .select('userId shiftId')
      .lean()) as Array<{ userId: mongoose.Types.ObjectId; shiftId: mongoose.Types.ObjectId }>;
    const freeShifts = (await PickerShift.find({ _id: { $in: free } })
      .select('name date startTime endTime warehouseKey workforceRole')
      .lean()) as ShiftLike[];
    const shiftById = new Map(freeShifts.map((s) => [String(s._id), s]));
    await PickerShift.updateMany(
      { _id: { $in: free }, status: { $in: ['SCHEDULED', 'ACTIVE'] } },
      { $set: { status: 'CANCELLED' } },
    );
    if (holders.length > 0) {
      await PickerShiftAssignment.updateMany(
        { shiftId: { $in: free }, status: 'ASSIGNED' },
        { $set: { status: 'CANCELLED', cancelledAt: new Date() } },
      );
      for (const h of holders) {
        const shift = shiftById.get(String(h.shiftId));
        if (shift) await notifyPickersOfShiftChange([h.userId], shift, 'cancelled');
        else emitToPicker(String(h.userId), SHIFT_STATUS_EVENT, { shiftId: String(h.shiftId), shiftStatus: null, slotStatus: 'CANCELLED' });
      }
    }
  }
  return { withdrawn: free.map(String), inProgress: [...working] };
}

/**
 * Periodic sweep: every dated slot that is due to change (running, ended, or
 * an ACTIVE row whose times were edited back into the future).
 */
export async function syncShiftLifecycle(now: Date = new Date()): Promise<number> {
  const yesterday = new Date(hubDayStart(now).getTime() - 86400000);
  const candidates = (await PickerShift.find({
    date: { $ne: null },
    $or: [
      { status: 'ACTIVE' },
      { status: 'SCHEDULED', date: { $lte: hubDayEnd(now) } },
      { status: 'SCHEDULED', startAt: null },
      { status: 'COMPLETED', date: { $gte: yesterday } },
    ],
  })
    .select('_id date startTime endTime status startAt endAt')
    .lean()) as any[];
  return reconcileShiftLifecycle(candidates, now);
}

function toShiftSlotDto(
  shift: any,
  bookedCount: number,
  mine: MyAssignment | null,
  hubName: string | null,
  now: Date = new Date(),
): ShiftSlotDto {
  const capacity = shift.capacity ?? 1;
  const booked = Boolean(mine);
  const day = shift.date ? new Date(shift.date) : hubDayStart(now);
  const window = shiftWindow({ ...shift, date: day });
  const nowMs = now.getTime();
  const bookingState = bookingStateOf(shift, mine, bookedCount, capacity, window, nowMs);
  const startOpensAt = window.startAt ? new Date(window.startAt.getTime() - START_EARLY_MINUTES * 60000) : null;
  const canStart = bookingState === 'booked'
    && Boolean(startOpensAt) && nowMs >= (startOpensAt as Date).getTime()
    && (!window.endAt || nowMs < window.endAt.getTime());
  const endLabel = formatHhMm(shift.endTime);
  return {
    id: String(shift._id),
    label: shift.name,
    date: hubDateKey(day),
    startTime: shift.startTime || '',
    endTime: shift.endTime || '',
    timeDisplay: timeRangeDisplay(shift.startTime, shift.endTime, shift.time),
    payDisplay: payDisplay(shift.basePay, shift.hasIncentive, shift.isSurge),
    basePayPerHour: shift.basePay ?? null,
    hasIncentive: Boolean(shift.hasIncentive),
    isSurge: Boolean(shift.isSurge),
    capacity,
    bookedCount,
    remainingSlots: Math.max(0, capacity - bookedCount),
    booked,
    isBookedByMe: booked,
    status: toApiShiftStatus(shift.status, bookedCount, capacity),
    hubId: shift.warehouseKey || null,
    hubName,
    dateDisplay: dateDisplay(day),
    endDisplay: endLabel ? (window.isOvernight ? `${endLabel} (next day)` : endLabel) : null,
    startAt: window.startAt ? window.startAt.toISOString() : null,
    endAt: window.endAt ? window.endAt.toISOString() : null,
    durationMinutes: window.durationMinutes,
    isOvernight: window.isOvernight,
    breakMinutes: shift.breakDuration ?? 0,
    workforceRole: shift.workforceRole === 'rider' ? 'rider' : 'picker',
    bookingState,
    shiftStatus: bookingShiftStatus(mine, window, nowMs),
    myStatus: mine?.status ?? null,
    myStartedAt: mine?.startedAt ? new Date(mine.startedAt).toISOString() : null,
    myStartedAtDisplay: mine?.startedAt ? relativeDateTimeDisplay(new Date(mine.startedAt), now) : null,
    startOpensAt: startOpensAt ? startOpensAt.toISOString() : null,
    startOpensDisplay: startOpensAt ? relativeDateTimeDisplay(startOpensAt, now) : null,
    canBook: bookingState === 'available',
    canStart,
    serverNow: now.toISOString(),
    timezone: HUB_TIMEZONE,
  };
}

/** One bookable slot per template/day when the same hub was stored under several keys. */
export function dedupeHubShiftSlots(
  shifts: any[],
  canonicalHub: string | null,
  preferredIds: Set<string> = new Set(),
): any[] {
  const rank = (shift: { _id?: unknown; warehouseKey?: string }) => {
    if (preferredIds.has(String(shift._id))) return -1;
    const key = String(shift.warehouseKey || '');
    if (canonicalHub && key === canonicalHub) return 0;
    if (key === LEGACY_ADYAR_HUB_KEY) return 2;
    return 1;
  };
  const best = new Map<string, any>();
  for (const shift of shifts) {
    const day = shift.date ? new Date(shift.date).getTime() : 0;
    const id = `${shift.templateId || shift._id}|${day}|${shift.startTime || ''}|${shift.endTime || ''}`;
    const current = best.get(id);
    if (!current || rank(shift) < rank(current)) best.set(id, shift);
  }
  return [...best.values()].sort((a, b) => {
    const day = new Date(a.date || 0).getTime() - new Date(b.date || 0).getTime();
    return day || String(a.startTime || '').localeCompare(String(b.startTime || ''));
  });
}

/** Live booking counts for a set of shifts, excluding cancellations and no-shows. */
async function countBookings(shiftIds: mongoose.Types.ObjectId[]): Promise<Map<string, number>> {
  if (shiftIds.length === 0) return new Map();
  const rows = await PickerShiftAssignment.aggregate<{ _id: mongoose.Types.ObjectId; count: number }>([
    { $match: { shiftId: { $in: shiftIds }, status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] } } },
    { $group: { _id: '$shiftId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.count]));
}

async function hubNames(warehouseKeys: string[]): Promise<Map<string, string>> {
  const keys = warehouseKeys.filter(Boolean);
  if (keys.length === 0) return new Map();
  const { findWorkLocationByHubRef } = await import('./picker.hub');
  const names = new Map<string, string>();
  await Promise.all(keys.map(async (key) => {
    const hub = await findWorkLocationByHubRef(key);
    if (hub?.name) names.set(key, hub.name);
  }));
  return names;
}

/** Builds the API 18 DTO for one shift, used by book/unbook to return the patched slot. */
async function buildSlot(shift: any, pickerId: string): Promise<ShiftSlotDto> {
  const [counts, names, mine] = await Promise.all([
    countBookings([shift._id]),
    hubNames([shift.warehouseKey]),
    PickerShiftAssignment.findOne({
      userId: new mongoose.Types.ObjectId(pickerId),
      shiftId: shift._id,
      status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] },
    }).select('status startedAt').lean() as Promise<MyAssignment | null>,
  ]);
  return toShiftSlotDto(shift, counts.get(String(shift._id)) || 0, mine, names.get(shift.warehouseKey) || null);
}

// ─── List available shifts (API 18) ───────────────────────────────────────────

/**
 * Bookable slots for a day (or range), each annotated with the caller's own
 * booking state and live remaining capacity.
 *
 * Legacy `PickerShift` rows have no `date`; they are treated as recurring and
 * always included, which keeps pre-existing catalogue data usable.
 */
export async function listAvailableShifts(
  pickerId: string,
  params: { warehouseKey?: string; date?: string; dateFrom?: string; dateTo?: string },
): Promise<ShiftSlotDto[]> {
  const user = (await PickerUser.findById(pickerId).select('currentLocationId').lean()) as any;
  const warehouseKey = params.warehouseKey || user?.currentLocationId;

  // COMPLETED rows stay in the query: a slot that ended is still the picker's own
  // started / completed / expired card. Unbooked ended slots are filtered below.
  const query: Record<string, unknown> = { status: { $in: ['SCHEDULED', 'ACTIVE', 'COMPLETED'] } };
  if (warehouseKey) {
    // Dashboard slots are stored under the work-location ObjectId; pickers keep the store code.
    const aliases = await hubKeyAliases(warehouseKey);
    query.warehouseKey = { $in: aliases };
  }

  // With no explicit day the app is asking for its upcoming list. Yesterday is
  // included so an overnight shift that is still running stays visible.
  const explicit = Boolean(params.date || params.dateFrom || params.dateTo);
  const today = hubDayStart();
  const from = parseHubDate(params.dateFrom) || parseHubDate(params.date)
    || (explicit ? today : new Date(today.getTime() - 86400000));
  const to = params.dateTo
    ? hubDayEnd(parseHubDate(params.dateTo) as Date)
    : explicit
      ? hubDayEnd(parseHubDate(params.date) || from)
      : hubDayEnd(new Date(today.getTime() + (UPCOMING_DAYS - 1) * 86400000));
  query.$or = [{ date: { $gte: from, $lte: to } }, { date: null }, { date: { $exists: false } }];

  const rawShifts = (await PickerShift.find(query).sort({ date: 1, startTime: 1 }).lean()) as any[];
  if (rawShifts.length === 0) return [];

  const myAssignments = (await PickerShiftAssignment.find({
    userId: new mongoose.Types.ObjectId(pickerId),
    shiftId: { $in: rawShifts.map((s) => s._id) },
    status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] },
  })
    .select('shiftId status startedAt')
    .lean()) as Array<MyAssignment & { shiftId: mongoose.Types.ObjectId }>;
  const shifts = dedupeHubShiftSlots(
    rawShifts,
    warehouseKey ? await resolveWarehouseKey(warehouseKey, { fallbackToDefault: false }) : null,
    new Set(myAssignments.map((row) => String(row.shiftId))),
  );
  if (shifts.length === 0) return [];

  const now = new Date();
  await reconcileShiftLifecycle(shifts, now).catch((err) => {
    logger.error('[pickerShiftLifecycle] reconcile on read failed', { error: (err as Error)?.message });
  });

  const keptIds = new Set(shifts.map((s) => String(s._id)));
  const [counts, names] = await Promise.all([
    countBookings(shifts.map((s) => s._id)),
    hubNames(shifts.map((s) => s.warehouseKey)),
  ]);
  const keptAssignments = myAssignments.filter((row) => keptIds.has(String(row.shiftId)));
  myAssignments.splice(0, myAssignments.length, ...keptAssignments);

  const mine = new Map(myAssignments.map((a) => [String(a.shiftId), a]));
  return shifts
    .map((shift) =>
      toShiftSlotDto(shift, counts.get(String(shift._id)) || 0, mine.get(String(shift._id)) || null, names.get(shift.warehouseKey) || null, now),
    )
    // Slots that have already ended only matter to the picker who worked them.
    .filter((slot) => slot.booked || !slot.endAt || Date.parse(slot.endAt) > now.getTime());
}

export async function getMyShifts(pickerId: string) {
  return PickerShiftAssignment.find({
    userId: new mongoose.Types.ObjectId(pickerId),
    status: { $in: ['ASSIGNED', 'STARTED'] },
  })
    .populate('shiftId')
    .sort({ date: 1 })
    .lean();
}

// ─── Book (API 19) ────────────────────────────────────────────────────────────

/**
 * Books a slot for the calling rider, enforcing eligibility, capacity, duplicates
 * and overlaps — none of which the previous implementation checked.
 *
 * The capacity guard re-counts after insert and rolls back on overflow. A plain
 * pre-check is racy, and a unique index cannot express "at most N rows", so this
 * insert-then-verify is the narrowest correct approach without a transaction
 * (the deployment target is not guaranteed to be a replica set).
 */
export async function selectShift(pickerId: string, shiftId: string): Promise<{ assignmentId: string; shift: ShiftSlotDto }> {
  const userId = new mongoose.Types.ObjectId(pickerId);

  const user = (await PickerUser.findById(pickerId).select('status').lean()) as any;
  if (!user) throw AppError.notFound('Picker');
  if (String(user.status).toUpperCase() !== 'ACTIVE') {
    throw new AppError('Complete your onboarding before booking shifts.', 403, 'ONBOARDING_INCOMPLETE');
  }

  const shift = await PickerShift.findById(shiftId);
  if (!shift) throw new AppError('Shift not found', 404, 'SHIFT_NOT_FOUND');

  const shiftStatus = String(shift.status).toUpperCase();
  if (shiftStatus === 'CANCELLED' || shiftStatus === 'COMPLETED') {
    throw AppError.conflict('This slot is no longer open for booking.', 'SHIFT_CLOSED');
  }

  const startAt = shiftStartAt(shift);
  if (startAt && startAt.getTime() <= Date.now()) {
    throw AppError.conflict('This slot has already started.', 'SHIFT_CLOSED');
  }

  const existing = await PickerShiftAssignment.findOne({
    userId, shiftId: shift._id, status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] },
  });
  if (existing) {
    // Idempotent: the app treats a double-tap as success.
    return { assignmentId: String(existing._id), shift: await buildSlot(shift.toObject(), pickerId) };
  }

  const shiftDate = shift.date ? new Date(shift.date) : hubDayStart();
  await assertNoOverlap(pickerId, shift, shiftDate);

  const capacity = shift.capacity ?? 1;
  const assignment = await PickerShiftAssignment.create({
    userId,
    shiftId: shift._id,
    date: shiftDate,
    warehouseKey: shift.warehouseKey,
    status: 'ASSIGNED',
  });

  const booked = await PickerShiftAssignment.countDocuments({
    shiftId: shift._id, status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] },
  });
  if (booked > capacity) {
    await PickerShiftAssignment.deleteOne({ _id: assignment._id });
    throw AppError.conflict('This slot just filled up.', 'SHIFT_FULL');
  }

  const slot = await buildSlot(shift.toObject(), pickerId);
  emitToPicker(pickerId, SHIFT_STATUS_EVENT, { shiftId: slot.id, shiftStatus: slot.shiftStatus });
  return { assignmentId: String(assignment._id), shift: slot };
}

/** Refuses a booking whose hours overlap one the rider already holds that day. */
async function assertNoOverlap(pickerId: string, shift: any, shiftDate: Date): Promise<void> {
  const start = minutesOfDay(shift.startTime);
  const end = minutesOfDay(shift.endTime);
  if (start == null || end == null) return;

  const sameDay = (await PickerShiftAssignment.find({
    userId: new mongoose.Types.ObjectId(pickerId),
    status: { $in: ['ASSIGNED', 'STARTED'] },
    date: { $gte: hubDayStart(shiftDate), $lte: hubDayEnd(shiftDate) },
  })
    .populate('shiftId')
    .lean()) as any[];

  for (const assignment of sameDay) {
    const other = assignment.shiftId;
    if (!other || String(other._id) === String(shift._id)) continue;
    const otherStart = minutesOfDay(other.startTime);
    const otherEnd = minutesOfDay(other.endTime);
    if (otherStart == null || otherEnd == null) continue;
    if (start < otherEnd && otherStart < end) {
      throw new AppError(
        `This slot overlaps your booked ${other.name} shift.`,
        409,
        'SHIFT_OVERLAP',
        { conflictingShiftId: String(other._id), conflictingShiftName: other.name },
      );
    }
  }
}

// ─── Unbook (API 20) ──────────────────────────────────────────────────────────

export async function deselectShift(
  pickerId: string,
  shiftId: string,
  reason?: string,
): Promise<{ cancelled: boolean; shift: ShiftSlotDto }> {
  const assignment = await PickerShiftAssignment.findOne({
    userId: new mongoose.Types.ObjectId(pickerId),
    shiftId: new mongoose.Types.ObjectId(shiftId),
    status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] },
  });
  if (!assignment) throw new AppError('You do not hold this shift.', 404, 'ASSIGNMENT_NOT_FOUND');

  if (assignment.status !== 'ASSIGNED') {
    throw AppError.conflict('This shift has already started and cannot be released.', 'SHIFT_ALREADY_STARTED');
  }

  const shift = await PickerShift.findById(shiftId);
  if (!shift) throw new AppError('Shift not found', 404, 'SHIFT_NOT_FOUND');

  const startAt = shiftStartAt(shift);
  if (startAt && startAt.getTime() - Date.now() < CANCELLATION_CUTOFF_MINUTES * 60000) {
    throw AppError.conflict(
      `Slots cannot be released within ${CANCELLATION_CUTOFF_MINUTES} minutes of the start time.`,
      'CANCELLATION_WINDOW_CLOSED',
    );
  }

  const cancelled = await PickerShiftAssignment.findOneAndUpdate(
    { _id: assignment._id, status: 'ASSIGNED' },
    { $set: { status: 'CANCELLED', cancelledAt: new Date() } },
    { new: true },
  );
  if (!cancelled) {
    throw AppError.conflict('This shift has already started and cannot be released.', 'SHIFT_ALREADY_STARTED');
  }
  emitToPicker(pickerId, SHIFT_STATUS_EVENT, { shiftId, shiftStatus: null });

  if (reason) {
    // Kept on the action log rather than the assignment: the ops audit trail is
    // append-only, whereas an assignment can be re-created for the same slot.
    await PickerActionLog.create({
      userId: new mongoose.Types.ObjectId(pickerId),
      action: 'SHIFT_UNBOOKED',
      entityType: 'PickerShift',
      entityId: shiftId,
      details: { reason },
    });
  }

  return { cancelled: true, shift: await buildSlot(shift.toObject(), pickerId) };
}

// ─── Start shift / go online (API 22) ─────────────────────────────────────────

export interface StartShiftResultDto {
  assignmentId: string;
  shiftId: string;
  status: 'started';
  startedAt: string;
  isOnline: boolean;
  shift: { timeDisplay: string };
}

/**
 * Puts the rider online against a booked slot.
 *
 * `shiftId` is read from the body (falling back to the path parameter), which is
 * what fixes the previously always-404 `POST /shifts/start` route.
 */
function syncHhdAssignments(): void {
  void import('../hhd/hhd.shift-assign')
    .then((mod) => mod.notifyPickerShiftChanged())
    .catch(() => undefined);
}

export async function startShift(
  pickerId: string,
  shiftId: string,
  location?: { latitude: number; longitude: number; mocked?: boolean },
): Promise<StartShiftResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);

  const user = (await PickerUser.findById(pickerId).select('status currentLocationId').lean()) as any;
  if (!user) throw AppError.notFound('Picker');
  const userStatus = String(user.status).toUpperCase();
  if (userStatus !== 'ACTIVE' && userStatus !== 'PENDING') {
    throw new AppError('Complete your onboarding before going online.', 403, 'ONBOARDING_INCOMPLETE');
  }
  // PENDING riders are allowed only if their onboarding application has been submitted (under_review or approved)
  if (userStatus === 'PENDING') {
    const app = await PickerOnboardingApplication.findOne({ pickerId: userId }).lean() as any;
    if (!app || app.status === 'draft') {
      throw new AppError('Complete your onboarding before going online.', 403, 'ONBOARDING_INCOMPLETE');
    }
  }

  const alreadyStarted = await PickerShiftAssignment.findOne({ userId, status: 'STARTED' }).populate('shiftId');
  if (alreadyStarted) {
    if (String((alreadyStarted.shiftId as any)?._id) === String(shiftId)) {
      const shift = alreadyStarted.shiftId as any;
      await assertWithinGeofence(shift?.warehouseKey || user.currentLocationId, location);
      await PickerUser.updateOne(
        { _id: userId },
        { $set: { isOnline: true, onBreak: false, lastSeenAt: new Date() } },
      );
      syncHhdAssignments();
      // Idempotent re-start: recover HSD sockets that missed the first hub:changed
      // (connected with no hub, or still on a stale room).
      refreshLinkedHhdHub(pickerId);
      return buildStartResult(alreadyStarted, shift, true);
    }
    throw AppError.conflict('Another shift is already active. End it before starting a new one.', 'ANOTHER_SHIFT_ACTIVE');
  }

  const assignment = await PickerShiftAssignment.findOne({
    userId, shiftId: new mongoose.Types.ObjectId(shiftId), status: 'ASSIGNED',
  }).populate('shiftId');
  if (!assignment) {
    throw new AppError('You have not booked this shift.', 404, 'ASSIGNMENT_NOT_FOUND');
  }

  const shift = assignment.shiftId as any;
  assertShiftStartWindow(shift);
  await assertWithinGeofence(shift?.warehouseKey || user.currentLocationId, location);

  // ASSIGNED → STARTED only once: a concurrent request for the same booking
  // finds nothing to update and resolves to the idempotent result below.
  const startedAt = new Date();
  const started = await PickerShiftAssignment.findOneAndUpdate(
    { _id: assignment._id, status: 'ASSIGNED' },
    { $set: { status: 'STARTED', startedAt } },
    { new: true },
  );
  if (!started) {
    const current = await PickerShiftAssignment.findById(assignment._id).select('status startedAt shiftId');
    if (current?.status === 'STARTED') {
      syncHhdAssignments();
      // Concurrent start lost the race — still refresh so a lagging HSD socket catches up.
      // Coalesce in afterPickerShiftChange collapses duplicate work with the winner.
      refreshLinkedHhdHub(pickerId);
      return buildStartResult(current, shift, true);
    }
    throw AppError.conflict('This booking can no longer be started.', 'SHIFT_NOT_STARTABLE');
  }
  // Two different bookings started at the same moment: keep the first, undo this one.
  const running = await PickerShiftAssignment.find({ userId, status: 'STARTED' }).select('_id startedAt').sort({ startedAt: 1, _id: 1 }).lean();
  if (running.length > 1 && String(running[0]._id) !== String(started._id)) {
    await PickerShiftAssignment.updateOne(
      { _id: started._id, status: 'STARTED' },
      { $set: { status: 'ASSIGNED' }, $unset: { startedAt: 1 } },
    );
    throw AppError.conflict('Another shift is already active. End it before starting a new one.', 'ANOTHER_SHIFT_ACTIVE');
  }

  await PickerUser.updateOne(
    { _id: userId },
    {
      $set: {
        isOnline: true,
        onlineSince: startedAt,
        activeShiftId: assignment.shiftId,
        onBreak: false,
        lastSeenAt: startedAt,
        ...(location ? { gpsLocation: { ...location, timestamp: startedAt } } : {}),
      },
    },
  );

  emitToPicker(pickerId, SHIFT_STATUS_EVENT, { shiftId: String(shift?._id || started.shiftId), shiftStatus: 'STARTED' });
  notifyWorkforcePresence(pickerId, true);
  syncHhdAssignments();
  refreshLinkedHhdHub(pickerId);
  return buildStartResult(started, shift, true);
}

function buildStartResult(assignment: any, shift: any, isOnline: boolean): StartShiftResultDto {
  return {
    assignmentId: String(assignment._id),
    shiftId: String(shift?._id || assignment.shiftId),
    status: 'started',
    startedAt: new Date(assignment.startedAt || Date.now()).toISOString(),
    isOnline,
    shift: { timeDisplay: timeRangeDisplay(shift?.startTime, shift?.endTime, shift?.time) },
  };
}

/**
 * Geofence check against the hub. Missing coordinates are refused. A hub with no
 * pin still allows the start; the attendance row is flagged for manager review.
 */
async function assertWithinGeofence(
  warehouseKey?: string | null,
  location?: { latitude: number; longitude: number; accuracyM?: number; mocked?: boolean },
): Promise<void> {
  if (!location) {
    throw new AppError('Turn on Location/GPS to start your shift.', 400, 'LOCATION_REQUIRED');
  }
  if (location.mocked && process.env.NODE_ENV === 'production') {
    throw new AppError('Turn off mock location before starting your shift.', 403, 'MOCK_LOCATION');
  }
  if (!warehouseKey) {
    throw new AppError('Your shift is not linked to a hub.', 400, 'HUB_REQUIRED');
  }

  const { findWorkLocationByHubRef } = await import('./picker.hub');
  const hub = await findWorkLocationByHubRef(warehouseKey);
  const assessed = assessClockLocation({
    latitude: location.latitude,
    longitude: location.longitude,
    accuracyM: location.accuracyM,
    hubLatitude: hub?.coordinates?.latitude,
    hubLongitude: hub?.coordinates?.longitude,
    hubName: hub?.name,
    geofenceM: hub?.geofenceRadius || pickerConfig.geofenceMeters,
  });
  if (assessed.locationStatus === 'poor_accuracy') {
    throw new AppError(assessed.blocker || 'GPS accuracy is too low. Please wait a few seconds and try again.', 400, 'GPS_ACCURACY_LOW');
  }
  if (assessed.locationStatus === 'outside') {
    throw new AppError(assessed.blocker || 'You are too far from the hub to start your shift.', 403, 'OUTSIDE_GEOFENCE', {
      distanceM: assessed.distanceM,
      allowedRadiusMetres: hub?.geofenceRadius || pickerConfig.geofenceMeters,
    });
  }
}

// ─── End shift / go offline (API 23) ──────────────────────────────────────────

export interface EndShiftResultDto {
  assignmentId: string;
  status: 'completed';
  completedAt: string;
  isOnline: boolean;
  summary: { workedMinutes: number; ordersDelivered: number; earnings: number; cashInHand: number };
  warnings: string[];
}

/**
 * Takes the rider offline, refusing while a delivery is still open or while they
 * hold more COD cash than the carry limit allows.
 */
export async function endShift(
  pickerId: string,
  shiftId: string,
  location?: { latitude: number; longitude: number },
): Promise<EndShiftResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);

  const assignment = await PickerShiftAssignment.findOne({
    userId, shiftId: new mongoose.Types.ObjectId(shiftId), status: 'STARTED',
  });
  if (!assignment) throw new AppError('This shift has not been started.', 404, 'SHIFT_NOT_STARTED');

  const [openOrder, openBatch] = await Promise.all([
    Order.findOne({ pickerId: userId, riderStage: { $in: ['accepted', 'at_store', 'picked_up'] } }).select('_id orderNumber').lean(),
    PickerBulkBatch.findOne({ pickerId: userId, status: { $in: ['loading', 'ready', 'dispatched', 'in_transit'] } })
      .select('batchId').lean(),
  ]);
  if (openOrder) {
    throw new AppError('Finish your active delivery before going offline.', 409, 'ACTIVE_ORDER_IN_PROGRESS', {
      orderId: String((openOrder as any)._id),
      orderNumber: (openOrder as any).orderNumber,
    });
  }
  if (openBatch) {
    throw new AppError('Finish your active bulk batch before going offline.', 409, 'ACTIVE_ORDER_IN_PROGRESS', {
      batchId: (openBatch as any).batchId,
    });
  }

  const cashInHand = await getCashInHand(pickerId);
  if (cashInHand > pickerConfig.codOfflineCarryLimit) {
    throw new AppError(
      `Deposit your collected cash (${rupees(cashInHand)}) before ending the shift.`,
      409,
      'UNDEPOSITED_CASH',
      { cashInHand, allowedCarry: pickerConfig.codOfflineCarryLimit },
    );
  }

  const completedAt = new Date();
  const completed = await PickerShiftAssignment.findOneAndUpdate(
    { _id: assignment._id, status: 'STARTED' },
    { $set: { status: 'COMPLETED', completedAt } },
    { new: true },
  );
  if (!completed) throw new AppError('This shift has not been started.', 404, 'SHIFT_NOT_STARTED');

  await PickerUser.updateOne(
    { _id: userId },
    {
      $set: {
        isOnline: false,
        onlineSince: null,
        activeShiftId: null,
        onBreak: false,
        lastSeenAt: completedAt,
        ...(location ? { gpsLocation: { ...location, timestamp: completedAt } } : {}),
      },
    },
  );
  notifyWorkforcePresence(pickerId, false);

  const startedAt = assignment.startedAt ? new Date(assignment.startedAt) : completedAt;
  const workedMinutes = Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 60000));

  const [delivered] = await Order.aggregate<{ count: number; earnings: number }>([
    { $match: { pickerId: userId, riderStage: 'delivered', deliveredAt: { $gte: startedAt, $lte: completedAt } } },
    { $group: {
      _id: null,
      count: { $sum: 1 },
      earnings: {
        $sum: {
          $cond: [
            { $in: [{ $ifNull: ['$deliveryProof.status', ''] }, ['pending_review', 'rejected']] },
            0,
            { $ifNull: ['$riderPayout', 0] },
          ],
        },
      },
    } },
    { $project: { _id: 0, count: 1, earnings: 1 } },
  ]);

  emitToPicker(pickerId, SHIFT_STATUS_EVENT, { shiftId: String(assignment.shiftId), shiftStatus: 'COMPLETED' });
  syncHhdAssignments();
  refreshLinkedHhdHub(pickerId);
  return {
    assignmentId: String(assignment._id),
    status: 'completed',
    completedAt: completedAt.toISOString(),
    isOnline: false,
    summary: {
      workedMinutes,
      ordersDelivered: delivered?.count || 0,
      earnings: Math.round(delivered?.earnings || 0),
      cashInHand,
    },
    warnings: cashInHand > 0 ? ['UNDEPOSITED_CASH'] : [],
  };
}

/** The rider's currently running shift, used by the dashboard and cash deadline. */
export async function getActiveAssignment(pickerId: string) {
  return PickerShiftAssignment.findOne({
    userId: new mongoose.Types.ObjectId(pickerId),
    status: 'STARTED',
  })
    .populate('shiftId')
    .lean();
}

/**
 * Existence-only check for go-online mode (`shift` vs `shiftless`).
 * Avoids populate('shiftId') — Phase 28 measured goOnline only needs truthiness.
 */
export async function hasActiveStartedAssignment(pickerId: string): Promise<boolean> {
  const row = await PickerShiftAssignment.findOne({
    userId: new mongoose.Types.ObjectId(pickerId),
    status: 'STARTED',
  })
    .select('_id')
    .lean();
  return Boolean(row);
}

// ─── Shiftless go-online / go-offline (HomeScreen toggle) ─────────────────────

export interface GoOnlineResultDto {
  isOnline: boolean;
  onlineSince: string | null;
  mode: 'shiftless' | 'shift';
}

export interface GoOfflineResultDto {
  isOnline: boolean;
  warnings?: string[];
}

export type GoOnlinePreload = {
  status?: string;
  isOnline?: boolean;
  onlineSince?: Date | string | null;
  activeShiftId?: unknown;
  currentLocationId?: unknown;
  _id?: unknown;
};

/**
 * Puts the rider online without a booked shift slot (24h / shiftless mode).
 * Used by Rider HomeScreen when no ObjectId shift is selected.
 * `preloaded` may be the auth-loaded lean doc (Phase 28) — skips a second findById.
 */
export async function goOnline(
  pickerId: string,
  location?: { latitude: number; longitude: number },
  preloaded?: GoOnlinePreload | null,
): Promise<GoOnlineResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  let user: any = null;
  if (preloaded && String(preloaded._id || '') === pickerId && preloaded.status != null) {
    user = preloaded;
  } else {
    user = (await PickerUser.findById(pickerId)
      .select('status isOnline onlineSince activeShiftId currentLocationId')
      .lean()) as any;
  }
  if (!user) throw AppError.notFound('Picker');
  const goOnlineStatus = String(user.status).toUpperCase();
  if (goOnlineStatus !== 'ACTIVE' && goOnlineStatus !== 'PENDING') {
    throw new AppError('Complete your onboarding before going online.', 403, 'ONBOARDING_INCOMPLETE');
  }
  if (goOnlineStatus === 'PENDING') {
    const app = await PickerOnboardingApplication.findOne({ pickerId: userId }).lean() as any;
    if (!app || app.status === 'draft') {
      throw new AppError('Complete your onboarding before going online.', 403, 'ONBOARDING_INCOMPLETE');
    }
  }

  // Already online — idempotent success (HomeScreen re-taps / reconnect).
  if (user.isOnline) {
    // Re-push open offers in case socket missed handover while the app slept.
    void import('../../services/riderAssignment.notifier')
      .then(({ pushOpenOffersToRider }) => pushOpenOffersToRider(pickerId))
      .catch(() => { /* non-blocking */ });
    const active = await hasActiveStartedAssignment(pickerId);
    return {
      isOnline: true,
      onlineSince: user.onlineSince
        ? new Date(user.onlineSince).toISOString()
        : new Date().toISOString(),
      mode: active ? 'shift' : 'shiftless',
    };
  }

  // Shiftless go-online is presence for dispatch across the service area.
  // Hub geofence applies to booked shift start (`startShift`), not this toggle.
  // GPS is optional — recorded when present, never required to go online.
  const onlineSince = new Date();
  await PickerUser.updateOne(
    { _id: userId },
    {
      $set: {
        isOnline: true,
        onlineSince,
        onBreak: false,
        lastSeenAt: onlineSince,
        ...(location ? { gpsLocation: { ...location, timestamp: onlineSince } } : {}),
      },
    },
  );
  PickerActionLog.create({ userId, action: 'WENT_ONLINE', entityType: 'presence', details: { location: location ?? null } })
    .catch(() => { /* non-blocking */ });
  notifyWorkforcePresence(pickerId, true);

  // Push live open offers at this hub so the rider does not wait for sweeper TTL
  // when handover happened while nobody was online.
  void import('../../services/riderAssignment.notifier')
    .then(({ pushOpenOffersToRider }) => pushOpenOffersToRider(pickerId))
    .catch(() => { /* non-blocking */ });

  const active = await hasActiveStartedAssignment(pickerId);
  return {
    isOnline: true,
    onlineSince: onlineSince.toISOString(),
    mode: active ? 'shift' : 'shiftless',
  };
}

/**
 * Takes a shiftless (or already-online) rider offline. Same delivery/cash guards
 * as endShift so an open order cannot be abandoned.
 */
export async function goOffline(
  pickerId: string,
  location?: { latitude: number; longitude: number },
): Promise<GoOfflineResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const user = (await PickerUser.findById(pickerId).select('status isOnline activeShiftId').lean()) as any;
  if (!user) throw AppError.notFound('Picker');

  if (!user.isOnline) {
    return { isOnline: false, warnings: [] };
  }

  // If a booked shift is still STARTED, prefer ending that assignment so
  // attendance/shift state stays consistent with endShift.
  const active = await getActiveAssignment(pickerId);
  if (active) {
    const shiftId = String((active as any).shiftId?._id || (active as any).shiftId);
    const ended = await endShift(pickerId, shiftId, location);
    return { isOnline: ended.isOnline, warnings: ended.warnings };
  }

  const [openOrder, openBatch] = await Promise.all([
    Order.findOne({ pickerId: userId, riderStage: { $in: ['accepted', 'at_store', 'picked_up'] } })
      .select('_id orderNumber')
      .lean(),
    PickerBulkBatch.findOne({
      pickerId: userId,
      status: { $in: ['loading', 'ready', 'dispatched', 'in_transit'] },
    })
      .select('batchId')
      .lean(),
  ]);
  if (openOrder) {
    throw new AppError('Finish your active delivery before going offline.', 409, 'ACTIVE_ORDER_IN_PROGRESS', {
      orderId: String((openOrder as any)._id),
      orderNumber: (openOrder as any).orderNumber,
    });
  }
  if (openBatch) {
    throw new AppError('Finish your active bulk batch before going offline.', 409, 'ACTIVE_ORDER_IN_PROGRESS', {
      batchId: (openBatch as any).batchId,
    });
  }

  const cashInHand = await getCashInHand(pickerId);
  if (cashInHand > pickerConfig.codOfflineCarryLimit) {
    throw new AppError(
      `Deposit your collected cash (${rupees(cashInHand)}) before going offline.`,
      409,
      'UNDEPOSITED_CASH',
      { cashInHand, allowedCarry: pickerConfig.codOfflineCarryLimit },
    );
  }

  const now = new Date();
  await PickerUser.updateOne(
    { _id: userId },
    {
      $set: {
        isOnline: false,
        onlineSince: null,
        onBreak: false,
        lastSeenAt: now,
        ...(location ? { gpsLocation: { ...location, timestamp: now } } : {}),
      },
    },
  );
  PickerActionLog.create({ userId, action: 'WENT_OFFLINE', entityType: 'presence', details: { location: location ?? null, cashInHand } })
    .catch(() => { /* non-blocking */ });
  notifyWorkforcePresence(pickerId, false);

  return {
    isOnline: false,
    warnings: cashInHand > 0 ? ['UNDEPOSITED_CASH'] : [],
  };
}
