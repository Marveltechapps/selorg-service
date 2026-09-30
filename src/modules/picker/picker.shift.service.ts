import mongoose from 'mongoose';
import {
  PickerUser, PickerShift, PickerShiftAssignment, PickerWorkLocation, PickerActionLog, WorkforceRole,
} from './picker.models';
import { PickerOnboardingApplication } from './picker.rider.models';
import { Order } from '../orders/order.model';
import { PickerBulkBatch } from './picker.rider.models';
import { AppError } from '../../utils/AppError';
import { pickerConfig } from './picker.config';
import {
  timeRangeDisplay, rupees, hubDateKey, hubDayStart, hubDayEnd, parseHubDate,
  dateDisplay, timeOfDayDisplay, HUB_TIMEZONE,
} from './picker.format';
import { getCashInHand } from './picker.cash.service';
import { resolveShiftWindow, ShiftWindow } from '../hhd/hhd.availability.service';
import { resolveWarehouseKey } from './picker.hub';
import { activePickerTemplateIds, ensureTemplateShiftsForHub } from './picker.shift-template.service';
import { assertInsideGeofence, evaluateGeofence, loadHubGeofence } from './picker.geofence';
import { closeAttendance, closeOrphanAttendance, openAttendanceForAssignment } from './picker.attendance.service';
import { emitWorkforceShiftUpdate } from '../../services/realtime.service';

/**
 * Shift booking and online presence (APIs 18–23).
 *
 * `PickerShift` is the slot catalogue and `PickerShiftAssignment` is a rider's
 * claim on one. Everything the rider app needs beyond the raw slot — whether the
 * caller has booked it, how many places are left, the formatted time and pay
 * lines — is derived here so the app renders without further computation.
 */

/** Minutes before a shift starts after which a booking can no longer be released. */
const CANCELLATION_CUTOFF_MINUTES = parseInt(process.env.PICKER_SHIFT_CANCEL_CUTOFF_MINUTES || '60', 10);
/** How early before the scheduled start a booked shift may be started. */
const EARLY_START_MINUTES = Math.max(0, parseInt(process.env.PICKER_SHIFT_EARLY_START_MINUTES || '0', 10) || 0);
/** Days (from today) the picker app's upcoming view covers. */
const UPCOMING_DAYS = Math.max(1, parseInt(process.env.PICKER_SHIFT_LOOKAHEAD_DAYS || '7', 10) || 7);

const LIVE_BOOKING_STATUSES = ['ASSIGNED', 'STARTED', 'COMPLETED'];

export type ApiShiftStatus = 'open' | 'full' | 'closed' | 'started' | 'completed';

/** Caller-centric state of a slot, used by the picker app to pick its UI. */
export type ShiftBookingState = 'available' | 'full' | 'booked' | 'started' | 'completed' | 'expired' | 'closed';

export interface ShiftCallerContext {
  /** Workforce app the request came from (`X-Selorg-Client`). */
  clientRole?: WorkforceRole;
  /** Self-service start from the workforce app: a picker must send a fix inside the hub geofence. */
  enforceGeofence?: boolean;
  /** Reported accuracy (metres) of the fix sent with Start My Shift. */
  accuracyM?: number;
}

type MyAssignment = {
  shiftId: mongoose.Types.ObjectId;
  status: string;
  date?: Date | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
};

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
  workforceRole: WorkforceRole | null;
  breakMinutes: number;
  /** `"Tue, 29 Sep"` in the hub timezone. */
  dateDisplay: string;
  /** Absolute start/end instants; overnight and 24h slots end on a later hub day. */
  startAt: string | null;
  endAt: string | null;
  durationMinutes: number | null;
  isOvernight: boolean;
  /** Earliest instant Start My Shift is accepted, and its hub-local display. */
  startOpensAt: string | null;
  startOpensDisplay: string | null;
  endDisplay: string | null;
  bookingState: ShiftBookingState;
  myStatus: 'ASSIGNED' | 'STARTED' | 'COMPLETED' | null;
  myStartedAt: string | null;
  myStartedAtDisplay: string | null;
  canBook: boolean;
  canStart: boolean;
  /** Server clock at response time so clients never gate on the device clock alone. */
  serverNow: string;
  timezone: string;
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

/** Absolute window of a slot, overnight-aware. Bookings pin undated legacy slots to their booking day. */
export function slotWindow(shift: any, bookingDate?: Date | null, now: Date = new Date()): ShiftWindow | null {
  return resolveShiftWindow(
    { startTime: shift?.startTime, endTime: shift?.endTime, date: shift?.date ?? null },
    bookingDate ?? null,
    now,
  );
}

export function startOpensAt(window: ShiftWindow): Date {
  return new Date(window.startAt.getTime() - EARLY_START_MINUTES * 60000);
}

function windowDisplay(at: Date, now: Date): string {
  return hubDateKey(at) === hubDateKey(now) ? timeOfDayDisplay(at) : `${timeOfDayDisplay(at)}, ${dateDisplay(at)}`;
}

/** Role the caller acts as: the account's own role, else the client app, else picker. */
function callerRole(user: { workforceRole?: string | null } | null, ctx: ShiftCallerContext = {}): WorkforceRole {
  if (user?.workforceRole === 'picker' || user?.workforceRole === 'rider') return user.workforceRole;
  return ctx.clientRole || 'picker';
}

/** A Rider account cannot use Picker shift endpoints through the Picker app, and vice versa. */
function assertClientMatchesAccount(user: { workforceRole?: string | null } | null, ctx: ShiftCallerContext = {}): void {
  const account = user?.workforceRole;
  if (ctx.clientRole && (account === 'picker' || account === 'rider') && account !== ctx.clientRole) {
    throw new AppError('This shift is not available for your role.', 403, 'ROLE_MISMATCH');
  }
}

function assertShiftRole(shift: { workforceRole?: string | null }, role: WorkforceRole): void {
  if (shift.workforceRole && shift.workforceRole !== role) {
    throw new AppError('This shift is not available for your role.', 403, 'ROLE_MISMATCH');
  }
}

/** Canonical warehouseKey of the dark store the picker is assigned to, or null. */
export async function resolvePickerHubKey(user: { currentLocationId?: string | null; storeId?: unknown } | null): Promise<string | null> {
  if (!user) return null;
  const fromLocation = await resolveWarehouseKey(user.currentLocationId, { fallbackToDefault: false });
  if (fromLocation) return fromLocation;
  return user.storeId ? resolveWarehouseKey(String(user.storeId), { fallbackToDefault: false }) : null;
}

async function requirePickerHubKey(user: any): Promise<string> {
  const hubKey = await resolvePickerHubKey(user);
  if (!hubKey) {
    throw new AppError(
      "You're not assigned to a Dark Store yet. Please contact your hub manager.",
      409,
      'NO_DARK_STORE',
    );
  }
  return hubKey;
}

function assertShiftHub(shift: { warehouseKey?: string | null }, hubKey: string): void {
  if (shift.warehouseKey !== hubKey) {
    throw new AppError("You're not assigned to this Dark Store.", 403, 'WRONG_DARK_STORE');
  }
}

function toShiftSlotDto(
  shift: any,
  bookedCount: number,
  booked: boolean,
  hubName: string | null,
  mine: MyAssignment | null = null,
  now: Date = new Date(),
): ShiftSlotDto {
  const capacity = shift.capacity ?? 1;
  const window = slotWindow(shift, mine?.date, now);
  const opensAt = window ? startOpensAt(window) : null;
  const t = now.getTime();
  const ended = Boolean(window && t >= window.endAt.getTime());
  const begun = Boolean(window && t >= window.startAt.getTime());
  const shiftStatus = String(shift.status || '').toUpperCase();
  const myStatus = (mine?.status as ShiftSlotDto['myStatus']) || null;

  let bookingState: ShiftBookingState;
  if (myStatus === 'STARTED') bookingState = 'started';
  else if (myStatus === 'COMPLETED') bookingState = 'completed';
  else if (myStatus === 'ASSIGNED') bookingState = ended || shiftStatus === 'COMPLETED' ? 'expired' : shiftStatus === 'CANCELLED' ? 'closed' : 'booked';
  else if (shiftStatus === 'CANCELLED' || shiftStatus === 'COMPLETED') bookingState = 'closed';
  else if (ended) bookingState = 'expired';
  else if (begun) bookingState = 'closed';
  else if (bookedCount >= capacity) bookingState = 'full';
  else bookingState = 'available';

  // Slots without parseable times cannot be time-gated (the backend skips the check too).
  const canStart = bookingState === 'booked'
    && (!window || (t >= (opensAt as Date).getTime() && t < window.endAt.getTime()));
  const startedAt = mine?.startedAt ? new Date(mine.startedAt) : null;

  return {
    id: String(shift._id),
    label: shift.name,
    date: hubDateKey(window ? window.startAt : shift.date ? new Date(shift.date) : now),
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
    workforceRole: shift.workforceRole === 'picker' || shift.workforceRole === 'rider' ? shift.workforceRole : null,
    breakMinutes: Number(shift.breakDuration) || 0,
    dateDisplay: dateDisplay(window ? window.startAt : shift.date ? new Date(shift.date) : now),
    startAt: window ? window.startAt.toISOString() : null,
    endAt: window ? window.endAt.toISOString() : null,
    durationMinutes: window ? Math.round((window.endAt.getTime() - window.startAt.getTime()) / 60000) : null,
    isOvernight: Boolean(window && hubDateKey(window.startAt) !== hubDateKey(new Date(window.endAt.getTime() - 1))),
    startOpensAt: opensAt ? opensAt.toISOString() : null,
    startOpensDisplay: opensAt ? windowDisplay(opensAt, now) : null,
    endDisplay: window ? windowDisplay(window.endAt, window.startAt) : null,
    bookingState,
    myStatus,
    myStartedAt: startedAt ? startedAt.toISOString() : null,
    myStartedAtDisplay: startedAt ? windowDisplay(startedAt, now) : null,
    canBook: bookingState === 'available',
    canStart,
    serverNow: now.toISOString(),
    timezone: HUB_TIMEZONE,
  };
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
  const hubs = (await PickerWorkLocation.find({ warehouseKey: { $in: keys } })
    .select('warehouseKey name')
    .lean()) as Array<{ warehouseKey: string; name: string }>;
  return new Map(hubs.map((h) => [h.warehouseKey, h.name]));
}

/** Builds the API 18 DTO for one shift, used by book/unbook to return the patched slot. */
async function buildSlot(shift: any, pickerId: string): Promise<ShiftSlotDto> {
  const [counts, names, mine] = await Promise.all([
    countBookings([shift._id]),
    hubNames([shift.warehouseKey]),
    PickerShiftAssignment.findOne({
      userId: new mongoose.Types.ObjectId(pickerId),
      shiftId: shift._id,
      status: { $in: LIVE_BOOKING_STATUSES },
    }).select('shiftId status date startedAt completedAt').lean() as Promise<MyAssignment | null>,
  ]);
  return toShiftSlotDto(
    shift, counts.get(String(shift._id)) || 0, Boolean(mine), names.get(shift.warehouseKey) || null, mine,
  );
}

// ─── List available shifts (API 18) ───────────────────────────────────────────

export interface ListShiftsParams {
  warehouseKey?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  /** `upcoming`: yesterday (for running overnight shifts) through the lookahead window. */
  view?: 'upcoming';
}

/**
 * Bookable slots for a day (or range), each annotated with the caller's own
 * booking state and live remaining capacity.
 *
 * Pickers only ever see slots of their own assigned dark store and role;
 * Picker Shift Templates covering that store are materialised into slots first.
 * Riders keep the legacy behaviour (optional `warehouseKey`, untagged rows).
 *
 * Legacy `PickerShift` rows have no `date`; they are treated as recurring and
 * always included, which keeps pre-existing catalogue data usable.
 */
export async function listAvailableShifts(
  pickerId: string,
  params: ListShiftsParams,
  ctx: ShiftCallerContext = {},
): Promise<ShiftSlotDto[]> {
  const user = (await PickerUser.findById(pickerId).select('currentLocationId storeId workforceRole').lean()) as any;
  if (!user) throw AppError.notFound('Picker');
  assertClientMatchesAccount(user, ctx);
  const role = callerRole(user, ctx);
  const now = new Date();

  let from: Date;
  let to: Date;
  if (params.view === 'upcoming') {
    from = hubDayStart(new Date(now.getTime() - 86400000));
    to = hubDayEnd(new Date(now.getTime() + (UPCOMING_DAYS - 1) * 86400000));
  } else {
    from = parseHubDate(params.dateFrom) || parseHubDate(params.date) || hubDayStart();
    to = params.dateTo
      ? hubDayEnd(parseHubDate(params.dateTo) as Date)
      : hubDayEnd(parseHubDate(params.date) || from);
  }

  const query: Record<string, unknown> = {
    status: { $in: ['SCHEDULED', 'ACTIVE'] },
    // `null` also matches rows where the field is absent (legacy, role-agnostic).
    workforceRole: { $in: [role, null] },
  };

  if (role === 'picker') {
    const hubKey = await requirePickerHubKey(user);
    if (params.warehouseKey && params.warehouseKey !== hubKey) {
      throw new AppError("You're not assigned to this Dark Store.", 403, 'WRONG_DARK_STORE');
    }
    query.warehouseKey = hubKey;
    const today = hubDayStart(now);
    const generateFrom = from.getTime() > today.getTime() ? from : today;
    const days = Math.floor((to.getTime() - generateFrom.getTime()) / 86400000) + 1;
    if (days > 0) await ensureTemplateShiftsForHub(hubKey, generateFrom, Math.min(days, 31));
  } else {
    const warehouseKey = params.warehouseKey || user.currentLocationId;
    if (warehouseKey) query.warehouseKey = warehouseKey;
  }

  query.$and = [{ $or: [{ date: { $gte: from, $lte: to } }, { date: null }, { date: { $exists: false } }] }];

  const shifts = (await PickerShift.find(query).sort({ date: 1, startTime: 1 }).lean()) as any[];
  if (shifts.length === 0) return [];

  const [counts, names, myAssignments, activeTemplates] = await Promise.all([
    countBookings(shifts.map((s) => s._id)),
    hubNames(shifts.map((s) => s.warehouseKey)),
    PickerShiftAssignment.find({
      userId: new mongoose.Types.ObjectId(pickerId),
      shiftId: { $in: shifts.map((s) => s._id) },
      status: { $in: LIVE_BOOKING_STATUSES },
    })
      .select('shiftId status date startedAt completedAt')
      .lean() as Promise<MyAssignment[]>,
    shifts.some((s) => s.templateId) ? activePickerTemplateIds() : Promise.resolve(new Set<string>()),
  ]);

  const mine = new Map(myAssignments.map((a) => [String(a.shiftId), a]));
  return shifts
    .filter((shift) => {
      const my = mine.get(String(shift._id));
      if (my) return true;
      // Slots of a template that was deactivated on the dashboard stop being offered.
      if (shift.templateId && !activeTemplates.has(String(shift.templateId))) return false;
      const window = slotWindow(shift, null, now);
      return !window || window.endAt.getTime() > now.getTime();
    })
    .map((shift) => {
      const my = mine.get(String(shift._id)) || null;
      return toShiftSlotDto(
        shift, counts.get(String(shift._id)) || 0, Boolean(my), names.get(shift.warehouseKey) || null, my, now,
      );
    })
    .sort((a, b) => (a.startAt || '').localeCompare(b.startAt || ''));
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
 * Capacity is enforced by numbered seats under a unique index (see `claimSeat`),
 * which needs no transaction (the deployment target is not guaranteed to be a
 * replica set) and cannot overbook under concurrent requests.
 */
export async function selectShift(
  pickerId: string,
  shiftId: string,
  ctx: ShiftCallerContext = {},
): Promise<{ assignmentId: string; shift: ShiftSlotDto }> {
  const userId = new mongoose.Types.ObjectId(pickerId);

  const user = (await PickerUser.findById(pickerId).select('status currentLocationId storeId workforceRole').lean()) as any;
  if (!user) throw AppError.notFound('Picker');
  assertClientMatchesAccount(user, ctx);
  if (String(user.status).toUpperCase() !== 'ACTIVE') {
    throw new AppError('Complete your onboarding before booking shifts.', 403, 'ONBOARDING_INCOMPLETE');
  }
  const role = callerRole(user, ctx);

  const shift = await PickerShift.findById(shiftId);
  if (!shift) throw new AppError('Shift not found', 404, 'SHIFT_NOT_FOUND');

  assertShiftRole(shift, role);
  if (role === 'picker') assertShiftHub(shift, await requirePickerHubKey(user));

  const shiftStatus = String(shift.status).toUpperCase();
  if (shiftStatus === 'CANCELLED' || shiftStatus === 'COMPLETED') {
    throw AppError.conflict('This slot is no longer open for booking.', 'SHIFT_CLOSED');
  }

  const now = new Date();
  const shiftDate = shift.date ? new Date(shift.date) : hubDayStart(now);
  const window = slotWindow(shift, shiftDate, now);
  if (window && window.endAt.getTime() <= now.getTime()) {
    throw AppError.conflict('This shift has expired.', 'SHIFT_EXPIRED');
  }
  if (window && window.startAt.getTime() <= now.getTime()) {
    throw AppError.conflict('This slot has already started.', 'SHIFT_CLOSED');
  }

  const existing = await PickerShiftAssignment.findOne({
    userId, shiftId: shift._id, status: { $in: LIVE_BOOKING_STATUSES },
  });
  if (existing) {
    if (role === 'picker') throw AppError.conflict('This shift is already booked.', 'SHIFT_ALREADY_BOOKED');
    // Rider app contract: a double-tap is treated as success.
    return { assignmentId: String(existing._id), shift: await buildSlot(shift.toObject(), pickerId) };
  }

  await assertNoOverlap(pickerId, shift, shiftDate, now);

  const assignment = await claimSeat(shift, userId, shiftDate);
  return { assignmentId: String(assignment._id), shift: await buildSlot(shift.toObject(), pickerId) };
}

const FULL_MESSAGE = 'This shift is already fully booked. Please select another available shift.';

/**
 * Inserts the booking on the first free capacity seat. The unique
 * (shiftId, seat) index over live bookings makes overbooking impossible even
 * under concurrent requests; live rows booked before seats existed take seats
 * off the top of the range.
 */
async function claimSeat(shift: any, userId: mongoose.Types.ObjectId, shiftDate: Date) {
  const capacity = shift.capacity ?? 1;
  const live = (await PickerShiftAssignment.find({ shiftId: shift._id, status: { $in: LIVE_BOOKING_STATUSES } })
    .select('seat')
    .lean()) as Array<{ seat?: number }>;
  const seatless = live.filter((r) => typeof r.seat !== 'number').length;
  const taken = new Set(live.map((r) => r.seat).filter((s): s is number => typeof s === 'number'));
  const seats = Math.max(0, capacity - seatless);

  for (let seat = 0; seat < seats; seat++) {
    if (taken.has(seat)) continue;
    try {
      return await PickerShiftAssignment.create({
        userId,
        shiftId: shift._id,
        date: shiftDate,
        warehouseKey: shift.warehouseKey,
        status: 'ASSIGNED',
        seat,
      });
    } catch (err) {
      const e = err as { code?: number; keyPattern?: Record<string, unknown> };
      if (e?.code !== 11000) throw err;
      if (e.keyPattern && 'seat' in e.keyPattern) continue;
      // Concurrent double-tap: the (user, slot, day) index kept the first booking.
      throw AppError.conflict('This shift is already booked.', 'SHIFT_ALREADY_BOOKED');
    }
  }
  throw AppError.conflict(FULL_MESSAGE, 'SHIFT_FULL');
}

/** Refuses a booking whose absolute window overlaps one the picker already holds (overnight-aware). */
async function assertNoOverlap(pickerId: string, shift: any, shiftDate: Date, now: Date): Promise<void> {
  const mine = slotWindow(shift, shiftDate, now);
  if (!mine) return;

  const nearby = (await PickerShiftAssignment.find({
    userId: new mongoose.Types.ObjectId(pickerId),
    status: { $in: ['ASSIGNED', 'STARTED'] },
    $or: [
      { date: { $gte: hubDayStart(new Date(shiftDate.getTime() - 86400000)), $lte: hubDayEnd(new Date(shiftDate.getTime() + 86400000)) } },
      { date: null },
    ],
  })
    .populate('shiftId')
    .lean()) as any[];

  for (const assignment of nearby) {
    const other = assignment.shiftId;
    if (!other || String(other._id) === String(shift._id)) continue;
    const theirs = slotWindow(other, assignment.date, now);
    if (!theirs) continue;
    if (mine.startAt.getTime() < theirs.endAt.getTime() && theirs.startAt.getTime() < mine.endAt.getTime()) {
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

  assignment.status = 'CANCELLED';
  assignment.cancelledAt = new Date();
  await assignment.save();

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
export async function startShift(
  pickerId: string,
  shiftId: string,
  location?: { latitude: number; longitude: number },
  ctx: ShiftCallerContext = {},
): Promise<StartShiftResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);

  const user = (await PickerUser.findById(pickerId).select('status currentLocationId storeId workforceRole').lean()) as any;
  if (!user) throw AppError.notFound('Picker');
  assertClientMatchesAccount(user, ctx);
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
      // Idempotent re-tap / retry after a lost response: repair attendance if it was never opened.
      await openAttendanceForAssignment(alreadyStarted, alreadyStarted.shiftId as any, location);
      return buildStartResult(alreadyStarted, alreadyStarted.shiftId as any, true);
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
  const role = callerRole(user, ctx);
  await assertShiftStartable(user, shift, assignment.date, role);
  await assertWithinGeofence(shift?.warehouseKey || user.currentLocationId, location, {
    strict: ctx.enforceGeofence === true && role === 'picker',
    accuracyM: ctx.accuracyM,
  });

  // Conditional claim: of two concurrent starts only one flips ASSIGNED → STARTED.
  const startedAt = new Date();
  const claimed = await PickerShiftAssignment.findOneAndUpdate(
    { _id: assignment._id, status: 'ASSIGNED' },
    { $set: { status: 'STARTED', startedAt } },
    { new: true },
  );
  if (!claimed) {
    const current = await PickerShiftAssignment.findById(assignment._id).populate('shiftId');
    if (current?.status === 'STARTED') {
      await openAttendanceForAssignment(current, current.shiftId as any, location);
      return buildStartResult(current, current.shiftId as any, true);
    }
    throw AppError.conflict('This shift can no longer be started. Please refresh.', 'SHIFT_CLOSED');
  }

  await openAttendanceForAssignment(claimed, shift, location);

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

  emitWorkforceShiftUpdate(pickerId, { type: 'started', assignmentId: String(claimed._id), shiftId: String(shift?._id), startedAt: startedAt.toISOString() });
  return buildStartResult(claimed, shift, true);
}

/**
 * Server-side Start My Shift gate: role, dark store, slot state and the
 * absolute (overnight-aware) window. The device clock is never trusted.
 */
async function assertShiftStartable(user: any, shift: any, bookingDate: Date | null | undefined, role: WorkforceRole): Promise<void> {
  if (!shift) throw new AppError('Unable to start this shift. Please refresh and try again.', 404, 'SHIFT_NOT_FOUND');
  assertShiftRole(shift, role);
  if (role === 'picker') assertShiftHub(shift, await requirePickerHubKey(user));

  const shiftStatus = String(shift.status || '').toUpperCase();
  if (shiftStatus === 'CANCELLED') throw AppError.conflict('This shift was cancelled.', 'SHIFT_CLOSED');
  if (shiftStatus === 'COMPLETED') throw AppError.conflict('This shift has expired.', 'SHIFT_EXPIRED');

  const now = new Date();
  const window = slotWindow(shift, bookingDate, now);
  if (!window) return;
  const opensAt = startOpensAt(window);
  if (now.getTime() < opensAt.getTime()) {
    throw new AppError('Your shift has not started yet.', 409, 'SHIFT_TOO_EARLY', {
      startAt: window.startAt.toISOString(),
      startOpensAt: opensAt.toISOString(),
      serverNow: now.toISOString(),
    });
  }
  if (now.getTime() >= window.endAt.getTime()) {
    throw new AppError('This shift has expired.', 409, 'SHIFT_EXPIRED', { endAt: window.endAt.toISOString() });
  }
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
 * Geofence check against the hub. In strict mode (picker self-service start) a
 * fix, a configured hub location and acceptable accuracy are all mandatory.
 * Otherwise (rider app, HSD manager start) it is skipped when the client sends
 * no coordinates or the hub has none, so a missing fix cannot lock a rider out.
 */
async function assertWithinGeofence(
  warehouseKey: string | null | undefined,
  location: { latitude: number; longitude: number } | undefined,
  opts: { strict: boolean; accuracyM?: number },
): Promise<void> {
  if (!opts.strict && (!location || !warehouseKey)) return;

  const hub = await loadHubGeofence(warehouseKey);
  if (!opts.strict) {
    if (!hub || hub.latitude == null) return;
    const legacy = evaluateGeofence(hub, location);
    if (legacy.status === 'outside') assertInsideGeofence(legacy);
    return;
  }
  assertInsideGeofence(evaluateGeofence(hub, location, opts.accuracyM));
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
  if (!assignment) {
    // A retried checkout (lost response) or a shift the server already closed at its end.
    const finished = await PickerShiftAssignment.findOne({
      userId, shiftId: new mongoose.Types.ObjectId(shiftId), status: 'COMPLETED',
    }).sort({ completedAt: -1 });
    if (finished?.completedAt && Date.now() - finished.completedAt.getTime() < 24 * 3600000) {
      await closeAttendance({ assignmentId: finished._id }, finished.completedAt, {
        checkoutType: finished.completionType || 'manual',
      });
      return buildEndResult(finished, pickerId, await getCashInHand(pickerId));
    }
    throw new AppError('This shift has not been started.', 404, 'SHIFT_NOT_STARTED');
  }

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
    { $set: { status: 'COMPLETED', completedAt, completionType: 'manual' } },
    { new: true },
  );
  // Lost the race to a concurrent checkout or the shift-end sweep: report that outcome.
  const finished = completed || await PickerShiftAssignment.findById(assignment._id);
  if (!finished || finished.status !== 'COMPLETED' || !finished.completedAt) {
    throw new AppError('This shift has not been started.', 404, 'SHIFT_NOT_STARTED');
  }

  if (completed) {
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
  }
  await closeAttendance({ assignmentId: finished._id }, finished.completedAt, {
    checkoutType: finished.completionType || 'manual',
    location,
  });
  await closeOrphanAttendance({ userId: pickerId });
  emitWorkforceShiftUpdate(pickerId, {
    type: 'completed',
    assignmentId: String(finished._id),
    shiftId,
    completedAt: finished.completedAt.toISOString(),
  });

  return buildEndResult(finished, pickerId, cashInHand);
}

async function buildEndResult(
  assignment: { _id: unknown; startedAt?: Date | null; completedAt?: Date | null },
  pickerId: string,
  cashInHand: number,
): Promise<EndShiftResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const completedAt = assignment.completedAt ? new Date(assignment.completedAt) : new Date();
  const startedAt = assignment.startedAt ? new Date(assignment.startedAt) : completedAt;
  const workedMinutes = Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 60000));

  const [delivered] = await Order.aggregate<{ count: number; earnings: number }>([
    { $match: { pickerId: userId, riderStage: 'delivered', deliveredAt: { $gte: startedAt, $lte: completedAt } } },
    { $group: { _id: null, count: { $sum: 1 }, earnings: { $sum: '$riderPayout' } } },
    { $project: { _id: 0, count: 1, earnings: 1 } },
  ]);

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

/**
 * Puts the rider online without a booked shift slot (24h / shiftless mode).
 * Used by Rider HomeScreen when no ObjectId shift is selected.
 */
export async function goOnline(
  pickerId: string,
  location?: { latitude: number; longitude: number },
): Promise<GoOnlineResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const user = (await PickerUser.findById(pickerId)
    .select('status isOnline onlineSince activeShiftId currentLocationId')
    .lean()) as any;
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
    const active = await getActiveAssignment(pickerId);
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

  const active = await getActiveAssignment(pickerId);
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

  return {
    isOnline: false,
    warnings: cashInHand > 0 ? ['UNDEPOSITED_CASH'] : [],
  };
}
