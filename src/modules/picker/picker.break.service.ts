import mongoose from 'mongoose';
import { PickerAttendance, PickerShift, PickerUser } from './picker.models';
import { pickerConfig } from './picker.config';
import { hubDayEnd, hubDayStart } from './picker.format';
import { AppError } from '../../utils/AppError';
import { emitOpsUpdate } from '../../services/realtime.service';

/**
 * Picker breaks. Each attendance session carries a break allowance (the shift's
 * `breakDuration`, else `pickerConfig.defaultBreakMinutes`). Break time within the
 * allowance counts as shift time; anything beyond it is "overrun", excluded from
 * worked hours and reported separately. Only the picker ends a break.
 */

export interface BreakStatus {
  onBreak: boolean;
  allowanceSeconds: number;
  /** All break time in the session, including overrun. */
  totalSeconds: number;
  /** Break time within the allowance. */
  usedSeconds: number;
  remainingSeconds: number;
  /** Break time beyond the allowance; not counted as shift time. */
  overrunSeconds: number;
  currentBreakStartedAt: string | null;
  breaksTaken: number;
}

export interface BreakSplit {
  startTime: Date;
  endTime: Date | null;
  seconds: number;
  overrunSeconds: number;
}

type BreakRow = { startTime: Date; endTime?: Date | null };
type SessionLike = { breaks?: BreakRow[]; punchOut?: Date | null; breakAllowanceMinutes?: number | null } | null;

function oid(id: string) {
  return new mongoose.Types.ObjectId(id);
}

function openBreak(breaks: BreakRow[]): BreakRow | null {
  const last = breaks[breaks.length - 1];
  return last && !last.endTime ? last : null;
}

export function allowanceSecondsOf(rec: SessionLike): number {
  const minutes = rec?.breakAllowanceMinutes ?? pickerConfig.defaultBreakMinutes;
  return Math.max(0, Math.round(minutes * 60));
}

/** Each break with the part of it that went past the session allowance, in order taken. */
export function splitBreaks(rec: SessionLike, now = new Date()): BreakSplit[] {
  let allowanceLeft = allowanceSecondsOf(rec);
  return (rec?.breaks || []).map((b) => {
    const start = new Date(b.startTime);
    const end = b.endTime ? new Date(b.endTime) : rec?.punchOut ? new Date(rec.punchOut) : null;
    const seconds = Math.max(0, Math.floor(((end || now).getTime() - start.getTime()) / 1000));
    const allowed = Math.min(seconds, allowanceLeft);
    allowanceLeft -= allowed;
    return { startTime: start, endTime: end, seconds, overrunSeconds: seconds - allowed };
  });
}

export function breakOverrunSecondsOf(rec: SessionLike, now = new Date()): number {
  return splitBreaks(rec, now).reduce((s, b) => s + b.overrunSeconds, 0);
}

export function breakStatusOf(rec: SessionLike, now = new Date()): BreakStatus {
  const breaks = rec?.breaks || [];
  const open = openBreak(breaks);
  const allowanceSeconds = allowanceSecondsOf(rec);
  const splits = splitBreaks(rec, now);
  const totalSeconds = splits.reduce((s, b) => s + b.seconds, 0);
  const overrunSeconds = splits.reduce((s, b) => s + b.overrunSeconds, 0);
  const usedSeconds = totalSeconds - overrunSeconds;
  return {
    onBreak: Boolean(open),
    allowanceSeconds,
    totalSeconds,
    usedSeconds,
    remainingSeconds: Math.max(0, allowanceSeconds - usedSeconds),
    overrunSeconds,
    currentBreakStartedAt: open ? new Date(open.startTime).toISOString() : null,
    breaksTaken: breaks.length,
  };
}

/** Break allowance for a shift, in minutes. */
export async function breakAllowanceMinutesFor(shiftId?: string | null): Promise<number> {
  if (shiftId && mongoose.isValidObjectId(String(shiftId))) {
    const shift = await PickerShift.findById(shiftId).select('breakDuration').lean() as { breakDuration?: number } | null;
    if (shift?.breakDuration && shift.breakDuration > 0) return shift.breakDuration;
  }
  return pickerConfig.defaultBreakMinutes;
}

/**
 * Breaks that count against today's hub-day allowance.
 * A break that started yesterday and is still open (or ended today) counts only from today's midnight.
 */
export function breaksOnHubDay(breaks: BreakRow[], now = new Date()): BreakRow[] {
  const start = hubDayStart(now).getTime();
  const end = hubDayEnd(now).getTime();
  const todays: BreakRow[] = [];
  for (const row of breaks) {
    const began = new Date(row.startTime).getTime();
    if (!Number.isFinite(began)) continue;
    const ended = row.endTime ? new Date(row.endTime).getTime() : null;
    if (began >= start && began <= end) {
      todays.push(row);
      continue;
    }
    const stillOpen = ended == null;
    const endedToday = ended != null && ended >= start && ended <= end;
    if (began < start && (stillOpen || endedToday)) {
      todays.push({ startTime: new Date(start), endTime: stillOpen ? null : row.endTime });
    }
  }
  return todays;
}

function unscheduledStatus(user: { onBreak?: boolean; unscheduledBreaks?: BreakRow[] } | null, now = new Date()): BreakStatus {
  const status = breakStatusOf({
    breaks: breaksOnHubDay(user?.unscheduledBreaks || [], now),
    punchOut: null,
    breakAllowanceMinutes: pickerConfig.defaultBreakMinutes,
  }, now);
  return { ...status, onBreak: Boolean(user?.onBreak) || status.onBreak };
}

export async function getBreakStatus(pickerId: string): Promise<BreakStatus> {
  const rec = await PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null }).lean() as any;
  if (rec) return breakStatusOf(rec);
  const user = await PickerUser.findById(pickerId).select('onBreak unscheduledBreaks').lean() as
    | { onBreak?: boolean; unscheduledBreaks?: BreakRow[] }
    | null;
  return unscheduledStatus(user);
}

export async function startBreak(pickerId: string): Promise<BreakStatus> {
  const user = await PickerUser.findById(pickerId).select('isOnline').lean() as { isOnline?: boolean } | null;
  if (!user) throw AppError.notFound('Picker');
  if (!user.isOnline) throw new AppError('Go online before taking a break.', 409, 'RIDER_OFFLINE');

  const rec = await PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null });
  if (!rec) {
    const now = new Date();
    const user = await PickerUser.findById(pickerId).select('onBreak unscheduledBreaks');
    const current = unscheduledStatus(user);
    if (current.onBreak) return current;
    if (current.remainingSeconds <= 0) {
      throw new AppError('You have used your full break time for this shift.', 409, 'BREAK_LIMIT_REACHED');
    }
    const breaks = [...(user?.unscheduledBreaks || []), { startTime: now }];
    await PickerUser.updateOne(
      { _id: oid(pickerId) },
      { $set: { onBreak: true }, $push: { unscheduledBreaks: { startTime: now } } },
    );
    emitOpsUpdate('darkstore', { event: 'workforce_break' });
    return unscheduledStatus({ onBreak: true, unscheduledBreaks: breaks });
  }
  if (rec.breakAllowanceMinutes == null) {
    rec.breakAllowanceMinutes = await breakAllowanceMinutesFor(rec.shiftId);
    await rec.save();
  }
  if (rec.status === 'ON_BREAK' || openBreak(rec.breaks as BreakRow[])) return breakStatusOf(rec);
  if (breakStatusOf(rec).remainingSeconds <= 0) {
    throw new AppError('You have used your full break time for this shift.', 409, 'BREAK_LIMIT_REACHED');
  }
  const now = new Date();
  const updated = await PickerAttendance.findOneAndUpdate(
    { _id: rec._id, punchOut: null, status: { $ne: 'ON_BREAK' } },
    { $push: { breaks: { startTime: now } }, $set: { status: 'ON_BREAK' } },
    { new: true },
  ).lean() as any;
  if (!updated) return getBreakStatus(pickerId) as Promise<BreakStatus>;
  await PickerUser.updateOne({ _id: oid(pickerId) }, { $set: { onBreak: true } });
  emitOpsUpdate('darkstore', { event: 'workforce_break' });
  return breakStatusOf(updated, now);
}

export async function endBreak(pickerId: string): Promise<BreakStatus> {
  const rec = await PickerAttendance.findOne({ userId: oid(pickerId), punchOut: null });
  if (!rec) {
    const user = await PickerUser.findById(pickerId).select('onBreak unscheduledBreaks');
    const breaks = (user?.unscheduledBreaks || []) as BreakRow[];
    const open = openBreak(breaks);
    if (open) open.endTime = new Date();
    await PickerUser.updateOne(
      { _id: oid(pickerId) },
      { $set: { onBreak: false, unscheduledBreaks: breaks } },
    );
    emitOpsUpdate('darkstore', { event: 'workforce_break' });
    return unscheduledStatus({ onBreak: false, unscheduledBreaks: breaks });
  }
  if (rec.breakAllowanceMinutes == null) {
    rec.breakAllowanceMinutes = await breakAllowanceMinutesFor(rec.shiftId);
    await rec.save();
  }
  const brk = openBreak(rec.breaks as BreakRow[]);
  if (rec.status === 'ON_BREAK' || brk) {
    if (brk) brk.endTime = new Date();
    rec.status = 'ON_DUTY';
    rec.markModified('breaks');
    await rec.save();
  }
  await PickerUser.updateOne({ _id: oid(pickerId) }, { $set: { onBreak: false } });
  emitOpsUpdate('darkstore', { event: 'workforce_break' });
  return breakStatusOf(rec);
}
