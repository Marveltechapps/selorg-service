import mongoose from 'mongoose';
import {
  PickerAttendance, PickerShift, PickerShiftAssignment, PickerUser, CheckoutType,
} from './picker.models';
import { pickerConfig } from './picker.config';
import { loadPickerPayPolicy, otPayForMinutes } from './picker.pay';
import { hubDateKey, hubDayStart } from './picker.format';
import { resolveShiftWindow, ShiftWindow } from '../hhd/hhd.availability.service';
import * as pickerService from './picker.service';
import { emitWorkforceShiftUpdate } from '../../services/realtime.service';
import { logger } from '../../utils/logger';

/**
 * Attendance lifecycle for booked shifts.
 *
 * Worker → PickerShiftAssignment (booking) → PickerAttendance (one per booking,
 * `assignmentId`). Check-in reuses the booking's server `startedAt`; checkout
 * (manual or automatic at the slot's end) is a conditional write on
 * `punchOut: null`, so concurrent or repeated closes settle exactly once.
 */

const SWEEP_INTERVAL_MS = Math.max(
  10_000,
  parseInt(process.env.PICKER_AUTO_CHECKOUT_SWEEP_MS || '60000', 10) || 60_000,
);

type Coords = { latitude: number; longitude: number };
type ShiftTimes = { startTime?: string | null; endTime?: string | null; date?: Date | null; basePay?: number | null };

function minutesOfDay(hhmm?: string | null): number | null {
  const match = hhmm ? /^(\d{1,2}):(\d{2})/.exec(String(hhmm).trim()) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Scheduled length of a slot; end ≤ start rolls to the next day (overnight / 24h). */
export function scheduledMinutes(shift?: ShiftTimes | null): number {
  const start = minutesOfDay(shift?.startTime);
  const end = minutesOfDay(shift?.endTime);
  if (start == null || end == null) return pickerConfig.defaultShiftMinutes;
  return end > start ? end - start : end + 24 * 60 - start;
}

/** Minutes between the slot's absolute start and the check-in instant. */
function latenessMinutes(window: ShiftWindow | null, punchIn: Date): number {
  if (!window) return 0;
  return Math.max(0, Math.floor((punchIn.getTime() - window.startAt.getTime()) / 60000));
}

/** Window of the slot a booking-less punch-in belongs to (the occurrence that contains it, else its day's). */
function windowForPunch(shift: ShiftTimes, punchIn: Date): ShiftWindow | null {
  if (shift.date) return resolveShiftWindow(shift, null, punchIn);
  const previous = resolveShiftWindow(shift, new Date(punchIn.getTime() - 86400000), punchIn);
  if (previous && punchIn.getTime() < previous.endAt.getTime()) return previous;
  return resolveShiftWindow(shift, hubDayStart(punchIn), punchIn);
}

export interface WorkedTotals {
  totalWorkedMinutes: number;
  overtimeMinutes: number;
  overtimeHours: number;
  regularHours: number;
  status: 'present' | 'half-day';
  breaks: Array<{ startTime: Date; endTime: Date }>;
}

/**
 * Worked time from the actual check-in/checkout instants minus breaks. A break
 * still open at checkout ends at checkout. Overtime is time beyond the slot's
 * scheduled length; under half of it is a half day.
 */
export function computeWorkedTotals(
  punchIn: Date,
  punchOut: Date,
  breaks: Array<{ startTime: Date; endTime?: Date | null }>,
  shift?: ShiftTimes | null,
): WorkedTotals {
  const outMs = punchOut.getTime();
  const closedBreaks = (breaks || []).map((b) => {
    const start = new Date(b.startTime);
    const end = b.endTime ? new Date(Math.min(new Date(b.endTime).getTime(), outMs)) : punchOut;
    return { startTime: start, endTime: end };
  });
  const breakMinutes = closedBreaks.reduce(
    (sum, b) => sum + Math.max(0, Math.floor((b.endTime.getTime() - b.startTime.getTime()) / 60000)),
    0,
  );
  const elapsed = Math.max(0, Math.floor((outMs - punchIn.getTime()) / 60000));
  const totalWorkedMinutes = Math.max(0, elapsed - breakMinutes);
  const scheduled = scheduledMinutes(shift);
  const overtimeMinutes = Math.max(0, totalWorkedMinutes - scheduled);
  return {
    totalWorkedMinutes,
    overtimeMinutes,
    overtimeHours: Math.round((overtimeMinutes / 60) * 10) / 10,
    regularHours: Math.round(((totalWorkedMinutes - overtimeMinutes) / 60) * 10) / 10,
    status: totalWorkedMinutes < scheduled * 0.5 ? 'half-day' : 'present',
    breaks: closedBreaks,
  };
}

/** Base pay is the fixed monthly salary; a closed shift credits only its overtime to the wallet. */
async function creditShiftEarnings(userId: string, attendance: any): Promise<void> {
  if ((attendance.totalWorkedMinutes || 0) <= 0) return;
  const policy = await loadPickerPayPolicy();
  const amount = otPayForMinutes(policy, attendance.overtimeMinutes || 0);
  if (amount > 0) {
    await pickerService.creditEarnings(
      userId, amount, `Overtime ${hubDateKey(new Date(attendance.punchIn))}`, String(attendance._id),
    );
  }
}

async function loadShift(shiftId?: unknown): Promise<ShiftTimes | null> {
  if (!shiftId || !mongoose.isValidObjectId(String(shiftId))) return null;
  return PickerShift.findById(String(shiftId)).lean() as Promise<ShiftTimes | null>;
}

// ─── Check-in ─────────────────────────────────────────────────────────────────

/**
 * Opens (or returns) the attendance record for a STARTED booking. Idempotent:
 * the unique `assignmentId` index keeps one record per booking, and `punchIn`
 * is the booking's server `startedAt`, never a device time.
 */
export async function openAttendanceForAssignment(
  assignment: { _id: unknown; userId: unknown; shiftId: unknown; date?: Date | null; startedAt?: Date | null; warehouseKey?: string | null },
  shift: ShiftTimes & { _id?: unknown; warehouseKey?: string | null } | null,
  location?: Coords,
) {
  const assignmentId = new mongoose.Types.ObjectId(String(assignment._id));
  const userId = new mongoose.Types.ObjectId(String(assignment.userId));
  const shiftId = String((shift as any)?._id || assignment.shiftId);
  const warehouseKey = shift?.warehouseKey || assignment.warehouseKey || undefined;

  const existing = await PickerAttendance.findOne({ assignmentId });
  if (existing) return existing;

  // Close anything left open from an earlier booking so a worker never has two open records.
  await closeOrphanAttendance({ userId: String(userId) });

  // A booking-less punch-in made earlier today becomes this booking's attendance.
  const legacy = await PickerAttendance.findOneAndUpdate(
    { userId, punchOut: null, assignmentId: { $exists: false } },
    { $set: { assignmentId, shiftId, ...(warehouseKey ? { warehouseKey } : {}) } },
    { new: true },
  );
  if (legacy) return legacy;

  const punchIn = assignment.startedAt ? new Date(assignment.startedAt) : new Date();
  const window = shift ? resolveShiftWindow(shift, assignment.date ?? null, punchIn) : null;
  try {
    return await PickerAttendance.findOneAndUpdate(
      { assignmentId },
      {
        $setOnInsert: {
          userId,
          assignmentId,
          shiftId,
          warehouseKey,
          punchIn,
          locationIn: location,
          status: 'ON_DUTY',
          lateByMinutes: latenessMinutes(window, punchIn),
          breaks: [],
        },
      },
      { upsert: true, new: true },
    );
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) return PickerAttendance.findOne({ assignmentId });
    throw err;
  }
}

// ─── Checkout ─────────────────────────────────────────────────────────────────

export interface CloseResult {
  closed: boolean;
  attendance: any | null;
}

/**
 * Closes one open attendance at `at`. The write is conditional on
 * `punchOut: null`: when two closers race (manual checkout vs the shift-end
 * sweep, or a retried request) only the first records a checkout and credits
 * earnings; the other returns the already-closed record.
 */
export async function closeAttendance(
  filter: { assignmentId?: unknown; _id?: unknown },
  at: Date,
  opts: { checkoutType: CheckoutType; location?: Coords },
): Promise<CloseResult> {
  const query: Record<string, unknown> = { punchOut: null };
  if (filter._id) query._id = filter._id;
  if (filter.assignmentId) query.assignmentId = new mongoose.Types.ObjectId(String(filter.assignmentId));
  const open = await PickerAttendance.findOne(query).lean() as any;
  if (!open) return { closed: false, attendance: null };

  const punchIn = new Date(open.punchIn);
  const punchOut = new Date(Math.max(at.getTime(), punchIn.getTime()));
  const shift = await loadShift(open.shiftId);
  const totals = computeWorkedTotals(punchIn, punchOut, open.breaks || [], shift);

  const updated = await PickerAttendance.findOneAndUpdate(
    { _id: open._id, punchOut: null },
    {
      $set: {
        punchOut,
        ...(opts.location ? { locationOut: opts.location } : {}),
        breaks: totals.breaks,
        totalWorkedMinutes: totals.totalWorkedMinutes,
        overtimeMinutes: totals.overtimeMinutes,
        overtimeHours: totals.overtimeHours,
        regularHours: totals.regularHours,
        status: totals.status,
        checkoutType: opts.checkoutType,
      },
    },
    { new: true },
  ).lean();
  if (!updated) return { closed: false, attendance: await PickerAttendance.findById(open._id).lean() };

  await PickerUser.updateOne({ _id: open.userId }, { $set: { onBreak: false } });
  await creditShiftEarnings(String(open.userId), updated);
  return { closed: true, attendance: updated };
}

/**
 * Closes open attendance whose booking is no longer running (checked out,
 * cancelled, or auto-completed while the close step failed), and booking-less
 * punch-ins whose slot has ended. Open records with no resolvable end are left
 * untouched rather than closed at an invented time.
 */
export async function closeOrphanAttendance(scope: { userId?: string } = {}, now: Date = new Date()): Promise<number> {
  const query: Record<string, unknown> = { punchOut: null };
  if (scope.userId) query.userId = new mongoose.Types.ObjectId(scope.userId);
  const open = await PickerAttendance.find(query).select('_id userId assignmentId shiftId punchIn').lean() as any[];

  let closed = 0;
  for (const att of open) {
    let at: Date | null = null;
    let checkoutType: CheckoutType = 'auto_shift_end';

    if (att.assignmentId) {
      const booking = await PickerShiftAssignment.findById(att.assignmentId).populate('shiftId').lean() as any;
      if (booking?.status === 'STARTED') continue;
      const window = booking?.shiftId ? resolveShiftWindow(booking.shiftId, booking.date, now) : null;
      at = booking?.completedAt || booking?.cancelledAt || (window && window.endAt <= now ? window.endAt : null);
      if (booking?.completionType) checkoutType = booking.completionType;
    } else {
      const running = await PickerShiftAssignment.exists({ userId: att.userId, status: 'STARTED' });
      if (running) continue;
      const shift = await loadShift(att.shiftId);
      const window = shift ? windowForPunch(shift, new Date(att.punchIn)) : null;
      if (window && window.endAt <= now) at = window.endAt;
    }

    if (!at) continue;
    const result = await closeAttendance({ _id: att._id }, new Date(at), { checkoutType });
    if (result.closed) {
      closed += 1;
      emitWorkforceShiftUpdate(String(att.userId), { type: 'attendance_closed', attendanceId: String(att._id), checkoutType });
    }
  }
  return closed;
}

// ─── Automatic checkout at shift end ──────────────────────────────────────────

/**
 * Completes every STARTED booking whose slot window has ended, checking the
 * worker out at the slot's end instant. Each step is a conditional write, so
 * overlapping runs (several API instances, a restart mid-sweep) never double
 * complete, double close or double credit.
 */
export async function autoCheckoutEndedShifts(
  now: Date = new Date(),
  scope: { userIds?: string[] } = {},
): Promise<{ assignments: number; attendance: number }> {
  const userFilter = scope.userIds ? { userId: { $in: scope.userIds.map((id) => new mongoose.Types.ObjectId(id)) } } : {};
  const started = await PickerShiftAssignment.find({ status: 'STARTED', ...userFilter }).populate('shiftId').lean() as any[];
  let assignments = 0;
  let attendance = 0;

  for (const booking of started) {
    const shift = booking.shiftId;
    if (!shift) continue;
    const window = resolveShiftWindow(shift, booking.date, now);
    if (!window || now.getTime() < window.endAt.getTime()) continue;

    const completedAt = window.endAt;
    const completed = await PickerShiftAssignment.findOneAndUpdate(
      { _id: booking._id, status: 'STARTED' },
      { $set: { status: 'COMPLETED', completedAt, completionType: 'auto_shift_end' } },
      { new: true },
    ).lean();
    if (!completed) continue;
    assignments += 1;

    await PickerUser.updateOne(
      { _id: booking.userId, activeShiftId: shift._id },
      { $set: { isOnline: false, onlineSince: null, activeShiftId: null, onBreak: false, lastSeenAt: now } },
    );
    const closed = await closeAttendance({ assignmentId: booking._id }, completedAt, { checkoutType: 'auto_shift_end' });
    if (closed.closed) attendance += 1;

    logger.info('[auto-checkout] shift ended without checkout', {
      assignmentId: String(booking._id),
      pickerId: String(booking.userId),
      shiftId: String(shift._id),
      endAt: completedAt.toISOString(),
      attendanceClosed: closed.closed,
    });
    emitWorkforceShiftUpdate(String(booking.userId), {
      type: 'auto_checkout',
      assignmentId: String(booking._id),
      shiftId: String(shift._id),
      completedAt: completedAt.toISOString(),
    });
  }

  if (scope.userIds) {
    for (const userId of scope.userIds) attendance += await closeOrphanAttendance({ userId }, now);
  } else {
    attendance += await closeOrphanAttendance({}, now);
  }
  return { assignments, attendance };
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startAutoCheckoutSweeper(): void {
  if (timer) return;
  const tick = () => {
    if (running) return;
    running = true;
    autoCheckoutEndedShifts()
      .then((r) => {
        if (r.assignments || r.attendance) logger.info('[auto-checkout] sweep', r);
      })
      .catch((err) => logger.error('[auto-checkout] sweep failed', { error: (err as Error).message }))
      .finally(() => {
        running = false;
      });
  };
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref?.();
  // Settle shifts that ended while the server was down.
  tick();
  logger.info(`[auto-checkout] started — every ${SWEEP_INTERVAL_MS / 1000}s`);
}

export function stopAutoCheckoutSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
