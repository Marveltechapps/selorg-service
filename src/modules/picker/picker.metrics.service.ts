import mongoose from 'mongoose';
import { PickerUser, PickerAttendance, PickerTransaction, PickerWorkLocation } from './picker.models';
import { HHDUser, HHDCompletedOrder } from '../hhd/hhd.models';
import { accuracyPercent, accuracyRatio, summarizePickTiming } from '../hhd/hhd.metrics';
import { hubDayStart, hubDayEnd, hubDateKey, toHubTime } from './picker.format';
import { AppError } from '../../utils/AppError';

/**
 * Single source for every performance number the Picker app shows (Home and
 * Performance). Orders, pick timing and accuracy come from the picker's linked
 * HSD account (`picker_users.hhdUserId` → `hhd_completed_orders`, `hhd_users.accuracyStats`);
 * hours from `picker_attendance`; earnings from completed wallet credits.
 * Business day and week are hub-local (IST), weeks start Monday.
 */

const DAY_MS = 86400000;
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface AttendanceSpan {
  punchIn: Date | string;
  punchOut?: Date | string | null;
  totalWorkedMinutes?: number | null;
  breaks?: Array<{ startTime?: Date | string | null; endTime?: Date | string | null }> | null;
}

export interface WeekDayHours {
  d: string;
  date: string;
  minutes: number;
  pct: number;
  highlight: boolean;
}

export interface PickerMetrics {
  hub: { key: string | null; name: string | null };
  /** False when the picker has no HSD account yet, so there is no order data to read. */
  hsdLinked: boolean;
  completedToday: number;
  accuracy: {
    percent: number | null;
    successfulUnits: number;
    misScans: number;
    shortPicks: number;
  };
  speed: {
    slaCompliance: number | null;
    averagePickTimeSeconds: number | null;
    slaEligible: number;
    slaMet: number;
  };
  /** "Top N%" among Picker-role workers by HSD scan accuracy. */
  rank: string | null;
  earnings: { todayAmount: number };
  week: { days: WeekDayHours[]; totalMinutes: number };
}

function overlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/**
 * Worked minutes per hub day. A closed record inside one day uses its stored
 * `totalWorkedMinutes`; open or multi-day records are split at day boundaries
 * (open ones run to `now`), with break time removed from the day it fell in.
 */
export function workedMinutesByDay(records: AttendanceSpan[], dayStarts: Date[], now: Date): number[] {
  const totals = dayStarts.map(() => 0);
  for (const rec of records) {
    const start = new Date(rec.punchIn).getTime();
    const end = rec.punchOut ? new Date(rec.punchOut).getTime() : now.getTime();
    if (!(end > start)) continue;

    const dayIdx = dayStarts.findIndex((d) => start >= d.getTime() && start < d.getTime() + DAY_MS);
    const withinOneDay = dayIdx >= 0 && end <= dayStarts[dayIdx].getTime() + DAY_MS;
    if (rec.punchOut && withinOneDay && rec.totalWorkedMinutes != null) {
      totals[dayIdx] += Math.max(0, Number(rec.totalWorkedMinutes));
      continue;
    }

    const breaks = (rec.breaks || [])
      .filter((b) => b.startTime)
      .map((b) => ({
        s: new Date(b.startTime as Date).getTime(),
        e: b.endTime ? Math.min(new Date(b.endTime).getTime(), end) : end,
      }));
    dayStarts.forEach((d, i) => {
      const ds = d.getTime();
      const de = ds + DAY_MS;
      const worked = overlapMs(start, end, ds, de);
      if (worked <= 0) return;
      const onBreak = breaks.reduce((sum, b) => sum + overlapMs(b.s, b.e, Math.max(ds, start), Math.min(de, end)), 0);
      totals[i] += Math.max(0, Math.floor((worked - onBreak) / 60000));
    });
  }
  return totals;
}

/** Monday 00:00 (hub time) of the week containing `now`. */
export function hubWeekStart(now: Date): Date {
  const today = hubDayStart(now);
  const dow = toHubTime(now).getUTCDay();
  return new Date(today.getTime() - ((dow + 6) % 7) * DAY_MS);
}

async function accuracyRankLabel(ratio: number): Promise<string | null> {
  const linked = await PickerUser.find({ workforceRole: 'picker', hhdUserId: { $ne: null } })
    .select('hhdUserId')
    .lean() as Array<{ hhdUserId?: mongoose.Types.ObjectId | null }>;
  const ids = linked.map((p) => p.hhdUserId).filter(Boolean) as mongoose.Types.ObjectId[];
  if (!ids.length) return null;

  const ok = { $ifNull: ['$accuracyStats.successfulUnits', 0] };
  const counted = {
    $add: [ok, { $ifNull: ['$accuracyStats.misScans', 0] }, { $ifNull: ['$accuracyStats.shortPicks', 0] }],
  };
  const [row] = await HHDUser.aggregate<{ total: number; better: number }>([
    { $match: { _id: { $in: ids }, $expr: { $gt: [counted, 0] } } },
    { $project: { ratio: { $divide: [ok, counted] } } },
    { $group: { _id: null, total: { $sum: 1 }, better: { $sum: { $cond: [{ $gt: ['$ratio', ratio] }, 1, 0] } } } },
  ]);
  if (!row?.total) return null;
  return `Top ${Math.max(1, Math.ceil(((row.better + 1) / row.total) * 100))}%`;
}

export async function getPickerMetrics(
  pickerId: string,
  opts: { now?: Date; fullShiftMinutes: number },
): Promise<PickerMetrics> {
  const now = opts.now ?? new Date();
  const uid = new mongoose.Types.ObjectId(pickerId);
  const user = await PickerUser.findById(uid).select('currentLocationId hhdUserId').lean() as {
    currentLocationId?: string | null;
    hhdUserId?: mongoose.Types.ObjectId | null;
  } | null;
  if (!user) throw AppError.notFound('User');

  const hubKey = user.currentLocationId ? String(user.currentLocationId) : null;
  const hhdUserId = user.hhdUserId ? new mongoose.Types.ObjectId(String(user.hhdUserId)) : null;
  const from = hubDayStart(now);
  const to = hubDayEnd(now);
  const weekStart = hubWeekStart(now);
  const weekEnd = new Date(weekStart.getTime() + 7 * DAY_MS);

  const [hub, completed, hhdUser, attendance, credits] = await Promise.all([
    hubKey ? PickerWorkLocation.findOne({ warehouseKey: hubKey }).select('name').lean() as Promise<{ name?: string } | null> : null,
    hhdUserId
      ? HHDCompletedOrder.find({ userId: hhdUserId, completedAt: { $gte: from, $lte: to } })
        .select('pickTimeSeconds pickTime startedAt completedAt targetTime')
        .lean()
      : [],
    hhdUserId ? HHDUser.findById(hhdUserId).select('accuracyStats').lean() : null,
    PickerAttendance.find({
      userId: uid,
      punchIn: { $lt: weekEnd },
      $or: [{ punchOut: null }, { punchOut: { $gte: weekStart } }],
    }).select('punchIn punchOut totalWorkedMinutes breaks').lean() as Promise<AttendanceSpan[]>,
    PickerTransaction.aggregate<{ total: number }>([
      { $match: { userId: uid, type: 'credit', status: 'completed', createdAt: { $gte: from, $lte: to } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
  ]);

  const stats = (hhdUser as { accuracyStats?: Record<string, number> } | null)?.accuracyStats;
  const ratio = accuracyRatio(stats);
  const timing = summarizePickTiming(completed as never[]);

  const dayStarts = Array.from({ length: 7 }, (_, i) => new Date(weekStart.getTime() + i * DAY_MS));
  const minutes = workedMinutesByDay(attendance, dayStarts, now);
  const todayKey = hubDateKey(now);
  const days = dayStarts.map((d, i) => {
    const key = hubDateKey(d);
    return {
      d: DAY_NAMES[toHubTime(d).getUTCDay()],
      date: key,
      minutes: minutes[i],
      pct: opts.fullShiftMinutes > 0 ? Math.min(100, Math.round((minutes[i] / opts.fullShiftMinutes) * 100)) : 0,
      highlight: key === todayKey,
    };
  });

  return {
    hub: { key: hubKey, name: hub?.name || null },
    hsdLinked: Boolean(hhdUserId),
    completedToday: completed.length,
    accuracy: {
      percent: accuracyPercent(stats),
      successfulUnits: Number(stats?.successfulUnits || 0),
      misScans: Number(stats?.misScans || 0),
      shortPicks: Number(stats?.shortPicks || 0),
    },
    speed: {
      slaCompliance: timing.slaCompliance,
      averagePickTimeSeconds: timing.averagePickTimeSeconds,
      slaEligible: timing.slaEligible,
      slaMet: timing.slaMet,
    },
    rank: ratio == null ? null : await accuracyRankLabel(ratio),
    earnings: { todayAmount: credits[0]?.total || 0 },
    week: { days, totalMinutes: minutes.reduce((s, m) => s + m, 0) },
  };
}
