import mongoose from 'mongoose';
import { ShiftTemplate } from '../admin/admin-workforce.models';
import { PickerShift, PickerShiftAssignment, PickerWorkLocation } from './picker.models';
import { hubDateKey, hubDayStart, parseHubDate } from './picker.format';
import { withdrawShiftSlots } from './picker.shift.service';
import { logger } from '../../utils/logger';

/**
 * Publishes admin shift templates (`admin_shift_templates`) as bookable dated
 * slots in `picker_shifts`, which is the only catalogue the picker app reads.
 *
 * One slot per (template, hub, day) over a rolling horizon. Slots that already
 * have bookings are never cancelled or rescheduled underneath a picker.
 */

const HORIZON_DAYS = parseInt(process.env.PICKER_SHIFT_HORIZON_DAYS || '7', 10);
const SYNC_INTERVAL_MS = parseInt(process.env.PICKER_SHIFT_SYNC_INTERVAL_MS || '1800000', 10);
const ACTIVE_BOOKING = ['ASSIGNED', 'STARTED', 'COMPLETED'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface TemplateLike {
  _id: mongoose.Types.ObjectId;
  name: string;
  hours: string;
  days: string;
  dates?: string[];
  breakTime?: string;
  headcountTarget?: string;
  scope?: string;
  statusLabel?: string;
}

function isActive(t: Pick<TemplateLike, 'statusLabel'> | null | undefined): boolean {
  return String(t?.statusLabel || '').trim().toLowerCase() === 'active';
}

/** `"16:45-22:00"` / `"06:00 – 14:00"` → `{ start, end }` as zero-padded `HH:mm`. */
export function parseTemplateHours(hours: string): { start: string; end: string } | null {
  const times = String(hours || '').match(/\d{1,2}:\d{2}/g);
  if (!times || times.length < 2) return null;
  const pad = (t: string) => t.padStart(5, '0');
  return { start: pad(times[0]), end: pad(times[1]) };
}

/** `"Mon–Sun"`, `"Mon-Fri"`, `"Sat, Sun"`, `"Weekdays"`, `"Daily"` → set of weekday indexes (0 = Sun). */
export function parseTemplateDays(days: string): Set<number> {
  const all = new Set([0, 1, 2, 3, 4, 5, 6]);
  const text = String(days || '').trim().toLowerCase();
  if (!text || /daily|every|all/.test(text)) return all;
  if (/weekday/.test(text)) return new Set([1, 2, 3, 4, 5]);
  if (/weekend/.test(text)) return new Set([0, 6]);

  const idx = (token: string) => DAY_NAMES.indexOf(token.trim().slice(0, 3));
  const result = new Set<number>();
  for (const part of text.split(/[,/&]|\band\b/)) {
    const [from, to] = part.split(/[-–—]|\bto\b/).map((p) => p.trim()).filter(Boolean);
    const a = from ? idx(from) : -1;
    if (a < 0) continue;
    const b = to ? idx(to) : a;
    if (b < 0) { result.add(a); continue; }
    for (let d = a; ; d = (d + 1) % 7) {
      result.add(d);
      if (d === b) break;
    }
  }
  return result.size > 0 ? result : all;
}

/**
 * Hub days (from `today`) a template has slots on: its picked `dates` when it
 * has any — all of them, so far-off dates are published up front — otherwise
 * the matching weekdays over the rolling horizon.
 */
function templateDays(template: Pick<TemplateLike, 'days' | 'dates'>, today: Date): Date[] {
  if (template.dates && template.dates.length > 0) {
    return template.dates
      .map((d) => parseHubDate(d))
      .filter((d): d is Date => d !== null && d.getTime() >= today.getTime())
      .sort((a, b) => a.getTime() - b.getTime());
  }
  const weekdays = parseTemplateDays(template.days);
  const days: Date[] = [];
  for (let i = 0; i < HORIZON_DAYS; i += 1) {
    const day = new Date(today.getTime() + i * 86400000);
    const weekday = new Date(`${hubDateKey(day)}T00:00:00Z`).getUTCDay();
    if (weekdays.has(weekday)) days.push(day);
  }
  return days;
}

function firstInt(value: string | undefined, fallback: number): number {
  const m = String(value || '').match(/\d+/);
  return m ? parseInt(m[0], 10) : fallback;
}

/** Hubs a template's free-text `scope` covers: "All dark stores", or a list of hub keys / names. */
export async function hubsForScope(scope?: string): Promise<Array<{ warehouseKey: string; type: string }>> {
  const hubs = (await PickerWorkLocation.find({ isActive: true }).select('warehouseKey name type').lean()) as Array<{
    warehouseKey: string; name: string; type: string;
  }>;
  const { hubKeyAliases } = await import('./picker.hub');
  const resolved = await Promise.all(hubs.map(async (hub) => ({
    ...hub,
    aliases: (await hubKeyAliases(hub.warehouseKey)).map((alias) => alias.toLowerCase()),
  })));
  const text = String(scope || 'All dark stores').trim().toLowerCase();
  if (/^all\b/.test(text)) {
    if (/dark/.test(text)) return resolved.filter((h) => h.type === 'darkstore');
    if (/warehouse/.test(text)) return resolved.filter((h) => h.type === 'warehouse');
    return resolved;
  }
  const wanted = new Set(text.split(',').map((s) => s.trim()).filter(Boolean));
  const wantedAliases = new Set<string>();
  for (const token of wanted) {
    wantedAliases.add(token);
    for (const alias of await hubKeyAliases(token)) wantedAliases.add(alias.toLowerCase());
  }
  return resolved.filter((h) =>
    wantedAliases.has(h.warehouseKey.toLowerCase())
    || wanted.has(String(h.name).trim().toLowerCase())
    || h.aliases.some((alias) => wantedAliases.has(alias)),
  );
}

async function bookedShiftIds(shiftIds: mongoose.Types.ObjectId[]): Promise<Set<string>> {
  if (shiftIds.length === 0) return new Set();
  const ids = await PickerShiftAssignment.distinct('shiftId', { shiftId: { $in: shiftIds }, status: { $in: ACTIVE_BOOKING } });
  return new Set(ids.map(String));
}

/** Cancels a template's upcoming slots that nobody has booked; returns how many were cancelled. */
async function cancelUnbooked(filter: Record<string, unknown>): Promise<number> {
  const rows = (await PickerShift.find({ ...filter, status: 'SCHEDULED', date: { $gte: hubDayStart() } })
    .select('_id')
    .lean()) as Array<{ _id: mongoose.Types.ObjectId }>;
  const booked = await bookedShiftIds(rows.map((r) => r._id));
  const free = rows.filter((r) => !booked.has(String(r._id))).map((r) => r._id);
  if (free.length === 0) return 0;
  const res = await PickerShift.updateMany({ _id: { $in: free } }, { $set: { status: 'CANCELLED' } });
  return res.modifiedCount ?? 0;
}

/** Withdraws every unbooked upcoming slot of a deactivated template; booked slots still run. */
export async function retireTemplateSlots(templateId: string | mongoose.Types.ObjectId): Promise<number> {
  return cancelUnbooked({ templateId: new mongoose.Types.ObjectId(String(templateId)) });
}

/** What deleting a template would touch: upcoming slots, pickers booked on them, and slots being worked now. */
export async function templateImpact(templateId: string | mongoose.Types.ObjectId): Promise<{ upcomingSlots: number; bookedPickers: number; inProgress: number }> {
  const slots = (await PickerShift.find({
    templateId: new mongoose.Types.ObjectId(String(templateId)),
    status: { $in: ['SCHEDULED', 'ACTIVE'] },
    date: { $gte: hubDayStart() },
  }).select('_id').lean()) as Array<{ _id: mongoose.Types.ObjectId }>;
  const ids = slots.map((s) => s._id);
  if (ids.length === 0) return { upcomingSlots: 0, bookedPickers: 0, inProgress: 0 };
  const [bookedPickers, inProgress] = await Promise.all([
    PickerShiftAssignment.countDocuments({ shiftId: { $in: ids }, status: 'ASSIGNED' }),
    PickerShiftAssignment.countDocuments({ shiftId: { $in: ids }, status: 'STARTED' }),
  ]);
  return { upcomingSlots: ids.length, bookedPickers, inProgress };
}

/** Withdraws a deleted template's slots from the picker app, releasing bookings that have not started. */
export async function deleteTemplateSlots(templateId: string | mongoose.Types.ObjectId): Promise<number> {
  const { withdrawn } = await withdrawShiftSlots({ templateId: new mongoose.Types.ObjectId(String(templateId)) });
  return withdrawn.length;
}

/**
 * Brings one template's slots in line with its current definition over the
 * horizon: creates missing days, updates unbooked slots in place, revives
 * slots cancelled by an earlier edit, and cancels days/hubs no longer covered.
 */
export async function syncTemplateSlots(template: TemplateLike): Promise<{ created: number; updated: number; cancelled: number }> {
  const result = { created: 0, updated: 0, cancelled: 0 };
  if (!isActive(template)) {
    result.cancelled = await retireTemplateSlots(template._id);
    return result;
  }
  const hours = parseTemplateHours(template.hours);
  if (!hours) {
    logger.warn('[pickerShiftSync] template hours unparseable', { templateId: String(template._id), hours: template.hours });
    return result;
  }

  const hubs = await hubsForScope(template.scope);
  const capacity = firstInt(template.headcountTarget, 10);
  const breakDuration = firstInt(template.breakTime, 0);
  const today = hubDayStart();
  const days = templateDays(template, today);

  const existing = (await PickerShift.find({ templateId: template._id, date: { $gte: today } }).lean()) as any[];  const byKey = new Map(existing.map((s) => [`${s.warehouseKey}|${new Date(s.date).getTime()}`, s]));
  const booked = await bookedShiftIds(existing.map((s) => s._id));
  const wanted = new Set<string>();
  const fields = {
    name: template.name,
    startTime: hours.start,
    endTime: hours.end,
    capacity,
    breakDuration,
    workforceRole: 'picker',
  };

  const ops: any[] = [];
  for (const hub of hubs) {
    for (const day of days) {
      const key = `${hub.warehouseKey}|${day.getTime()}`;
      wanted.add(key);
      const row = byKey.get(key);
      if (!row) {
        ops.push({
          insertOne: {
            document: {
              ...fields,
              templateId: template._id,
              warehouseKey: hub.warehouseKey,
              locationType: hub.type,
              date: day,
              status: 'SCHEDULED',
              hasIncentive: true,
              isSurge: false,
            },
          },
        });
        result.created += 1;
        continue;
      }
      if (booked.has(String(row._id))) continue;
      const status = String(row.status).toUpperCase();
      if (status !== 'SCHEDULED' && status !== 'CANCELLED') continue;
      const changed = status === 'CANCELLED'
        || row.name !== fields.name || row.startTime !== fields.startTime || row.endTime !== fields.endTime
        || row.capacity !== fields.capacity || row.breakDuration !== fields.breakDuration;
      if (!changed) continue;
      // startAt / endAt are recomputed from the new times by the lifecycle sweep.
      ops.push({ updateOne: { filter: { _id: row._id }, update: { $set: { ...fields, status: 'SCHEDULED', startAt: null, endAt: null } } } });
      result.updated += 1;
    }
  }
  if (ops.length > 0) await PickerShift.bulkWrite(ops, { ordered: false });

  const dropped = existing
    .filter((s) => !wanted.has(`${s.warehouseKey}|${new Date(s.date).getTime()}`))
    .map((s) => s._id);
  if (dropped.length > 0) result.cancelled = await cancelUnbooked({ _id: { $in: dropped } });
  return result;
}

export async function syncTemplateSlotsById(templateId: string): Promise<void> {
  const template = (await ShiftTemplate.findById(templateId).lean()) as TemplateLike | null;
  if (!template) {
    await deleteTemplateSlots(templateId);
    return;
  }
  const res = await syncTemplateSlots(template);
  logger.info('[pickerShiftSync] template synced', { templateId, name: template.name, ...res });
}

/**
 * Rolling sweep: publishes every Active picker template, extends the horizon
 * for templates that already own slots, and withdraws slots whose template
 * was deleted or deactivated.
 */
export async function syncPublishedTemplates(): Promise<void> {
  const yesterday = new Date(hubDayStart().getTime() - 86400000);
  await withdrawShiftSlots({ status: 'CANCELLED', date: { $gte: yesterday } });

  const publishedIds = (await PickerShift.distinct('templateId', { templateId: { $ne: null } })) as mongoose.Types.ObjectId[];
  const templates = (await ShiftTemplate.find({
    appliesTo: 'Picker',
    $or: [{ _id: { $in: publishedIds } }, { statusLabel: 'Active' }],
  }).lean()) as TemplateLike[];
  const known = new Set(templates.map((t) => String(t._id)));

  for (const id of publishedIds) {
    if (!known.has(String(id))) await deleteTemplateSlots(id);
  }
  for (const t of templates) await syncTemplateSlots(t);
}

let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  syncPublishedTemplates()
    .catch((err) => logger.error('[pickerShiftSync] tick failed', { error: (err as Error)?.message }))
    .finally(() => { running = false; });
}

export function startPickerShiftTemplateSync(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, SYNC_INTERVAL_MS);
  timer.unref?.();
  logger.info(`[pickerShiftSync] started — every ${SYNC_INTERVAL_MS / 1000}s`);
}
