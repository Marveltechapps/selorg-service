import { pickerConfig } from './picker.config';
import { hubDateKey } from './picker.format';

/**
 * Attendance timing and classification rules. Pure functions over stored
 * timestamps so the punch-out path, the auto-checkout job and the read models
 * all apply the same figures.
 *
 * - Scheduled duration = shift end − shift start (an end at/before the start is next day).
 * - Expected punch-out = actual punch-in + scheduled duration (late/early punch-in shifts it).
 * - Classification on worked ÷ scheduled: < 50% ABSENT, 50% to < 80% HALF_DAY, ≥ 80% FULL_DAY.
 */

export type AttendanceClass = 'ABSENT' | 'HALF_DAY' | 'FULL_DAY';
/** Stored `PickerAttendance.status` value for each class (existing enum). */
export type StoredAttendanceStatus = 'absent' | 'half-day' | 'present';

export const HALF_DAY_MIN_PERCENT = 50;
export const FULL_DAY_MIN_PERCENT = 80;

const CLASS_TO_STATUS: Record<AttendanceClass, StoredAttendanceStatus> = {
  ABSENT: 'absent',
  HALF_DAY: 'half-day',
  FULL_DAY: 'present',
};

const STATUS_TO_CLASS: Record<string, AttendanceClass> = {
  absent: 'ABSENT',
  'half-day': 'HALF_DAY',
  present: 'FULL_DAY',
};

type ShiftTimes = { startTime?: string | null; endTime?: string | null } | null | undefined;
type SessionTimes = { punchIn: Date | string; expectedPunchOut?: Date | string | null };

export function parseHhMmMinutes(hhmm?: string | null): number | null {
  const match = hhmm ? /^(\d{1,2}):(\d{2})/.exec(String(hhmm).trim()) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Shift length in minutes from its `HH:mm` times; overnight (and equal times = 24h) aware. */
export function shiftDurationMinutes(shift: ShiftTimes, fallback = pickerConfig.defaultShiftMinutes): number {
  const start = parseHhMmMinutes(shift?.startTime);
  const end = parseHhMmMinutes(shift?.endTime);
  if (start == null || end == null) return fallback;
  return end > start ? end - start : end + 24 * 60 - start;
}

export function expectedPunchOutAt(punchIn: Date, scheduledMinutes: number): Date {
  return new Date(punchIn.getTime() + scheduledMinutes * 60000);
}

/**
 * Scheduled minutes a session is measured against: the span fixed at punch-in
 * (`expectedPunchOut − punchIn`), so later shift edits don't move it. Sessions
 * opened before `expectedPunchOut` existed fall back to the shift's times.
 */
export function sessionScheduledMinutes(rec: SessionTimes, shift: ShiftTimes): number {
  if (rec.expectedPunchOut) {
    const span = Math.round((new Date(rec.expectedPunchOut).getTime() - new Date(rec.punchIn).getTime()) / 60000);
    if (span > 0) return span;
  }
  return shiftDurationMinutes(shift);
}

/** When an open session closes on its own: stored expected punch-out, else punch-in + scheduled. */
export function sessionExpectedPunchOut(rec: SessionTimes, shift: ShiftTimes): Date {
  if (rec.expectedPunchOut) return new Date(rec.expectedPunchOut);
  return expectedPunchOutAt(new Date(rec.punchIn), shiftDurationMinutes(shift));
}

/** Unrounded percentage of the scheduled duration that was worked. */
export function workedPercentage(workedMinutes: number, scheduledMinutes: number): number {
  if (!(scheduledMinutes > 0)) return 0;
  return (Math.max(0, workedMinutes) / scheduledMinutes) * 100;
}

/** Thresholds compared in integer space so 240/480 and 384/480 land exactly on 50% / 80%. */
export function classifyAttendance(workedMinutes: number, scheduledMinutes: number): {
  attendanceStatus: AttendanceClass;
  status: StoredAttendanceStatus;
  workedPercentage: number;
} {
  const worked = Math.max(0, workedMinutes);
  let attendanceStatus: AttendanceClass;
  if (!(scheduledMinutes > 0)) attendanceStatus = worked > 0 ? 'FULL_DAY' : 'ABSENT';
  else if (worked * 100 >= scheduledMinutes * FULL_DAY_MIN_PERCENT) attendanceStatus = 'FULL_DAY';
  else if (worked * 100 >= scheduledMinutes * HALF_DAY_MIN_PERCENT) attendanceStatus = 'HALF_DAY';
  else attendanceStatus = 'ABSENT';
  return {
    attendanceStatus,
    status: CLASS_TO_STATUS[attendanceStatus],
    workedPercentage: workedPercentage(worked, scheduledMinutes),
  };
}

/** Class of a closed record from its stored status; null while the session is open. */
export function attendanceClassOf(status?: string | null): AttendanceClass | null {
  return status ? STATUS_TO_CLASS[status] ?? null : null;
}

export function attendanceClassLabel(cls: AttendanceClass | null): string | null {
  if (cls === 'FULL_DAY') return 'Full Day';
  if (cls === 'HALF_DAY') return 'Half Day';
  if (cls === 'ABSENT') return 'Absent';
  return null;
}

// ─── Daily regular / overtime split ─────────────────────────────────────────
//
// Several sessions (separately booked shifts) on one business date share one
// regular allowance: the scheduled duration of the day's first session. Worked
// time past it is overtime once it exceeds the hub's OT grace. Each session
// keeps the overtime it added at checkout, so the day's OT is never re-paid.

/**
 * Hub-local `YYYY-MM-DD` a session's hours belong to: the stored value, else
 * the booked shift's date, else the punch-in day. An overnight shift therefore
 * stays on the day it was booked for.
 */
export function attendanceBusinessDate(
  rec: { businessDate?: string | null; punchIn: Date | string },
  shift?: { date?: Date | string | null } | null,
): string {
  if (rec.businessDate) return rec.businessDate;
  if (shift?.date) return hubDateKey(new Date(shift.date));
  return hubDateKey(new Date(rec.punchIn));
}

/** Extra minutes only count as OT once they exceed the hub's grace window; then all of them count. */
export function computeOvertime(workedMinutes: number, scheduled: number, graceMinutes = 0): number {
  const extra = workedMinutes - scheduled;
  return extra > graceMinutes ? extra : 0;
}

/**
 * Overtime a session adds to its day: the day's OT after this session minus
 * the OT already credited to the day's earlier sessions.
 */
export function sessionOvertimeMinutes(input: {
  sessionWorkedMinutes: number;
  earlierWorkedMinutes: number;
  earlierOvertimeMinutes: number;
  regularMinutes: number;
  graceMinutes: number;
}): number {
  const dayWorked = input.earlierWorkedMinutes + Math.max(0, input.sessionWorkedMinutes);
  const dayOt = computeOvertime(dayWorked, input.regularMinutes, input.graceMinutes);
  return Math.max(0, Math.min(Math.max(0, input.sessionWorkedMinutes), dayOt - input.earlierOvertimeMinutes));
}

export interface DaySessionSplit {
  workedMinutes: number;
  regularMinutes: number;
  overtimeMinutes: number;
}

/**
 * Splits a business day's sessions (chronological) into regular and OT minutes.
 * Closed sessions keep their stored `overtimeMinutes` (what payroll credited);
 * sessions without one (still open) are computed live.
 */
export function splitDaySessions(
  sessions: Array<{ workedMinutes: number; storedOvertimeMinutes?: number | null }>,
  regularMinutes: number,
  graceMinutes: number,
): { sessions: DaySessionSplit[]; workedMinutes: number; regularMinutes: number; overtimeMinutes: number } {
  let worked = 0;
  let ot = 0;
  const out: DaySessionSplit[] = [];
  for (const s of sessions) {
    const w = Math.max(0, s.workedMinutes);
    const sessionOt = s.storedOvertimeMinutes != null
      ? Math.max(0, s.storedOvertimeMinutes)
      : sessionOvertimeMinutes({
        sessionWorkedMinutes: w,
        earlierWorkedMinutes: worked,
        earlierOvertimeMinutes: ot,
        regularMinutes,
        graceMinutes,
      });
    worked += w;
    ot += sessionOt;
    out.push({ workedMinutes: w, regularMinutes: Math.max(0, w - sessionOt), overtimeMinutes: sessionOt });
  }
  return { sessions: out, workedMinutes: worked, regularMinutes: Math.max(0, worked - ot), overtimeMinutes: ot };
}
