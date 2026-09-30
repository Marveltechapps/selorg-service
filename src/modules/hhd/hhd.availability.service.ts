import mongoose from 'mongoose';
import { HHDUser } from './hhd.models';
import {
  PickerUser,
  PickerShiftAssignment,
  IPickerUser,
} from '../picker/picker.models';
import { hubDayStart } from '../picker/picker.format';
import { evaluateHsdEligibility, HSD_ACCESS_MESSAGE, HsdAccessCode } from './hhd.access.service';
import { effectiveHubKey, hubsMatch } from './hhd.claim';

/**
 * Whether a Picker may receive HSD orders right now. The inputs are the
 * workforce records ops and the Picker app already maintain: an ACTIVE picker
 * account, a STARTED `PickerShiftAssignment` whose slot window contains now,
 * `isOnline`, and not on break.
 */

export const AVAILABILITY_CODE = {
  SHIFT_NOT_STARTED: 'SHIFT_NOT_STARTED',
  OUTSIDE_SHIFT_WINDOW: 'OUTSIDE_SHIFT_WINDOW',
  PICKER_OFFLINE: 'PICKER_OFFLINE',
  PICKER_ON_BREAK: 'PICKER_ON_BREAK',
} as const;
export type AvailabilityCode = (typeof AVAILABILITY_CODE)[keyof typeof AVAILABILITY_CODE];

const AVAILABILITY_MESSAGE: Record<AvailabilityCode, string> = {
  SHIFT_NOT_STARTED: 'Start your shift to receive orders.',
  OUTSIDE_SHIFT_WINDOW: 'Your shift is not running right now. Orders are assigned only during shift hours.',
  PICKER_OFFLINE: 'You are offline. Go online to receive orders.',
  PICKER_ON_BREAK: 'You are on a break. Orders resume when the break ends.',
};

export interface ShiftWindow {
  startAt: Date;
  endAt: Date;
}

export interface ShiftSummary extends ShiftWindow {
  assignmentId: string;
  shiftId: string;
  name: string;
}

export interface PickerAvailability {
  eligible: boolean;
  code: AvailabilityCode | HsdAccessCode | null;
  message: string | null;
  hubKey: string;
  pickerId: string | null;
  isOnline: boolean;
  onBreak: boolean;
  /** The STARTED shift, if any (even when outside its window). */
  activeShift: ShiftSummary | null;
  /** A booked, not yet started slot running now — what "Start shift" will start. */
  startableShift: ShiftSummary | null;
}

function minutesOfDay(hhmm?: string | null): number | null {
  const match = hhmm ? /^(\d{1,2}):(\d{2})/.exec(String(hhmm)) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function windowOnDay(day: Date, startMin: number, endMin: number): ShiftWindow {
  const base = hubDayStart(day).getTime();
  const startAt = new Date(base + startMin * 60000);
  // Overnight slots (18:00 – 04:00) end on the following hub day.
  const endAt = new Date(base + endMin * 60000 + (endMin <= startMin ? 86400000 : 0));
  return { startAt, endAt };
}

/**
 * Absolute window of a shift slot. Dated slots (and bookings, which always
 * carry the slot date) resolve to that day; legacy undated slots recur daily,
 * so today's and yesterday's occurrence are both considered.
 */
export function resolveShiftWindow(
  shift: { startTime?: string | null; endTime?: string | null; date?: Date | null },
  bookingDate: Date | null | undefined,
  now: Date = new Date(),
): ShiftWindow | null {
  const startMin = minutesOfDay(shift.startTime);
  const endMin = minutesOfDay(shift.endTime);
  if (startMin == null || endMin == null) return null;

  const day = bookingDate || shift.date;
  if (day) return windowOnDay(new Date(day), startMin, endMin);

  const today = windowOnDay(now, startMin, endMin);
  const yesterday = windowOnDay(new Date(now.getTime() - 86400000), startMin, endMin);
  return isWithin(yesterday, now) ? yesterday : today;
}

export function isWithin(window: ShiftWindow | null, now: Date = new Date()): boolean {
  if (!window) return false;
  const t = now.getTime();
  return t >= window.startAt.getTime() && t < window.endAt.getTime();
}

type PopulatedAssignment = {
  _id: mongoose.Types.ObjectId;
  date?: Date | null;
  shiftId?: {
    _id: mongoose.Types.ObjectId;
    name?: string;
    startTime?: string;
    endTime?: string;
    date?: Date | null;
  } | null;
};

function summarize(a: PopulatedAssignment, now: Date): ShiftSummary | null {
  if (!a.shiftId) return null;
  const window = resolveShiftWindow(a.shiftId, a.date, now);
  if (!window) return null;
  return {
    assignmentId: String(a._id),
    shiftId: String(a.shiftId._id),
    name: a.shiftId.name || 'Shift',
    ...window,
  };
}

async function findLinkedPicker(hhdUserId: string): Promise<IPickerUser | null | 'conflict'> {
  const links = (await PickerUser.find({ hhdUserId: new mongoose.Types.ObjectId(hhdUserId) })
    .limit(2)) as IPickerUser[];
  if (links.length > 1) return 'conflict';
  return links[0] ?? null;
}

export async function getPickerAvailability(
  hhdUserId: string,
  now: Date = new Date(),
): Promise<PickerAvailability> {
  const hhd = await HHDUser.findById(hhdUserId).select('role isActive warehouse darkstore').lean();
  const hubKey = effectiveHubKey((hhd?.warehouse || hhd?.darkstore || null) as string | null);
  const base: PickerAvailability = {
    eligible: false,
    code: null,
    message: null,
    hubKey,
    pickerId: null,
    isOnline: false,
    onBreak: false,
    activeShift: null,
    startableShift: null,
  };

  const picker = hhd ? await findLinkedPicker(hhdUserId) : null;
  if (picker === 'conflict') {
    return { ...base, code: 'HSD_IDENTITY_CONFLICT', message: HSD_ACCESS_MESSAGE.HSD_IDENTITY_CONFLICT };
  }
  const denial = evaluateHsdEligibility(picker, hhd);
  if (denial || !picker) {
    const code = denial || 'HSD_ACCOUNT_NOT_FOUND';
    return { ...base, code, message: HSD_ACCESS_MESSAGE[code] };
  }

  const pickerOid = picker._id as mongoose.Types.ObjectId;
  const [started, booked] = await Promise.all([
    PickerShiftAssignment.findOne({ userId: pickerOid, status: 'STARTED' })
      .populate('shiftId')
      .lean() as Promise<PopulatedAssignment | null>,
    PickerShiftAssignment.find({
      userId: pickerOid,
      status: 'ASSIGNED',
      date: { $gte: hubDayStart(new Date(now.getTime() - 86400000)) },
    })
      .populate('shiftId')
      .lean() as Promise<PopulatedAssignment[]>,
  ]);

  const activeShift = started ? summarize(started, now) : null;
  const startableShift = started
    ? null
    : booked
        .map((a) => summarize(a, now))
        .find((s): s is ShiftSummary => !!s && isWithin(s, now)) ?? null;

  const result: PickerAvailability = {
    ...base,
    pickerId: String(pickerOid),
    isOnline: Boolean(picker.isOnline),
    onBreak: Boolean(picker.onBreak),
    activeShift,
    startableShift,
  };

  let code: AvailabilityCode | null = null;
  if (!started) code = AVAILABILITY_CODE.SHIFT_NOT_STARTED;
  else if (!isWithin(activeShift, now)) code = AVAILABILITY_CODE.OUTSIDE_SHIFT_WINDOW;
  else if (!picker.isOnline) code = AVAILABILITY_CODE.PICKER_OFFLINE;
  else if (picker.onBreak) code = AVAILABILITY_CODE.PICKER_ON_BREAK;

  if (code) return { ...result, code, message: AVAILABILITY_MESSAGE[code] };
  return { ...result, eligible: true };
}

export interface EligibleHhdPicker {
  hhdUserId: string;
  pickerId: string;
  hubKey: string;
}

/** Every HSD account that may receive orders now, optionally limited to one hub. */
export async function listEligibleHhdPickers(
  hubKey?: string | null,
  now: Date = new Date(),
): Promise<EligibleHhdPicker[]> {
  const pickers = (await PickerUser.find({
    workforceRole: 'picker',
    status: 'ACTIVE',
    isOnline: true,
    onBreak: { $ne: true },
    hhdUserId: { $ne: null },
  })
    .select('_id hhdUserId workforceRole status')
    .lean()) as Array<{ _id: mongoose.Types.ObjectId; hhdUserId: mongoose.Types.ObjectId; workforceRole: string; status: string }>;
  if (pickers.length === 0) return [];

  const linkCount = new Map<string, number>();
  for (const p of pickers) {
    const key = String(p.hhdUserId);
    linkCount.set(key, (linkCount.get(key) || 0) + 1);
  }

  const [starts, hhds] = await Promise.all([
    PickerShiftAssignment.find({ userId: { $in: pickers.map((p) => p._id) }, status: 'STARTED' })
      .populate('shiftId')
      .lean() as Promise<Array<PopulatedAssignment & { userId: mongoose.Types.ObjectId }>>,
    HHDUser.find({ _id: { $in: pickers.map((p) => p.hhdUserId) } })
      .select('_id role isActive warehouse darkstore')
      .lean(),
  ]);
  const startByPicker = new Map(starts.map((s) => [String(s.userId), s]));
  const hhdById = new Map(hhds.map((h) => [String(h._id), h]));

  const out: EligibleHhdPicker[] = [];
  for (const p of pickers) {
    const hhdId = String(p.hhdUserId);
    if (linkCount.get(hhdId) !== 1) continue;
    const hhd = hhdById.get(hhdId);
    if (!hhd || evaluateHsdEligibility(p, hhd)) continue;
    const start = startByPicker.get(String(p._id));
    if (!start || !isWithin(summarize(start, now), now)) continue;
    const pickerHub = effectiveHubKey((hhd.warehouse || hhd.darkstore || null) as string | null);
    if (hubKey && !hubsMatch(pickerHub, hubKey)) continue;
    out.push({ hhdUserId: hhdId, pickerId: String(p._id), hubKey: pickerHub });
  }
  return out;
}
