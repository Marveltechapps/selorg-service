import mongoose from 'mongoose';
import { ShiftTemplate } from '../admin/admin-workforce.models';
import { Store } from '../store/store.model';
import { PickerShift, PickerWorkLocation } from './picker.models';
import { hubDayStart } from './picker.format';
import { logger } from '../../utils/logger';

/**
 * Bridges dashboard Shift Templates (`admin_shift_templates`) to bookable
 * `PickerShift` slots.
 *
 * A template is a recurring definition ("Shift 1 · Early, 06:00 – 14:00,
 * Mon–Sun, 8 per store, All dark stores"); the picker app books concrete,
 * dated, capacity-limited slots. Slots are generated lazily for the dark store
 * and days a picker is looking at, keyed on (templateId, warehouseKey, date) so
 * repeated calls never duplicate a slot. Existing slots are never rewritten —
 * bookings already reference them.
 */

const HUB_OFFSET_MINUTES = parseInt(process.env.PICKER_HUB_UTC_OFFSET_MINUTES || '330', 10);
const GENERATION_CACHE_MS = 60_000;
const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const GENERIC_SCOPE_WORDS = new Set(['dark', 'store', 'stores', 'darkstore', 'darkstores', 'hub', 'hubs']);

type TemplateRow = {
  _id: mongoose.Types.ObjectId;
  name: string;
  hours?: string;
  days?: string;
  breakTime?: string;
  headcountTarget?: string;
  scope?: string;
};

type HubDescriptor = { warehouseKey: string; name: string; address: string; code: string };

const generatedAt = new Map<string, number>();

function hhmm(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** `"06:00 – 14:00"`, `"6:00 PM - 4:00 AM"`, `"22.00 to 06.00"` → `{ startTime, endTime }` in 24h. */
export function parseTemplateHours(raw?: string | null): { startTime: string; endTime: string } | null {
  const matches = [...String(raw || '').matchAll(/(\d{1,2})[:.](\d{2})\s*(am|pm)?/gi)];
  if (matches.length < 2) return null;
  const toTime = (m: RegExpMatchArray): string | null => {
    let h = Number(m[1]);
    const min = Number(m[2]);
    const meridiem = m[3]?.toLowerCase();
    if (meridiem === 'pm' && h < 12) h += 12;
    if (meridiem === 'am' && h === 12) h = 0;
    if (h === 24 && min === 0) h = 0;
    if (h > 23 || min > 59) return null;
    return hhmm(h, min);
  };
  const startTime = toTime(matches[0]);
  const endTime = toTime(matches[1]);
  return startTime && endTime ? { startTime, endTime } : null;
}

/** `"Mon–Sun"`, `"Sat–Sun"`, `"Mon, Wed, Fri"`, `"Daily"`, `"Weekdays"` → set of weekday indexes (0 = Sunday). */
export function parseTemplateDays(raw?: string | null): Set<number> | null {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) return null;
  if (/\b(daily|every ?day|all ?days|all week)\b/.test(value)) return new Set([0, 1, 2, 3, 4, 5, 6]);
  if (/\bweekdays?\b/.test(value)) return new Set([1, 2, 3, 4, 5]);
  if (/\bweekends?\b/.test(value)) return new Set([0, 6]);

  const days = new Set<number>();
  for (const part of value.split(/[,;/&]|\band\b/)) {
    const tokens = [...part.matchAll(/(sun|mon|tue|wed|thu|fri|sat)[a-z]*/g)].map((m) => DAY_INDEX[m[1]]);
    if (tokens.length === 0) continue;
    const isRange = tokens.length === 2 && /[–—-]|\bto\b/.test(part);
    if (isRange) {
      for (let d = tokens[0], guard = 0; guard < 7; d = (d + 1) % 7, guard++) {
        days.add(d);
        if (d === tokens[1]) break;
      }
    } else {
      tokens.forEach((d) => days.add(d));
    }
  }
  return days.size > 0 ? days : null;
}

/** `"30 min"`, `"1 hour"`, `"1h 30m"`, `"45"` → minutes. */
export function parseTemplateBreakMinutes(raw?: string | null): number {
  const value = String(raw || '').toLowerCase();
  const hours = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours)\b/.exec(value);
  const minutes = /(\d+)\s*(m|min|mins|minute|minutes)\b/.exec(value);
  if (hours || minutes) {
    return Math.round((hours ? Number(hours[1]) * 60 : 0) + (minutes ? Number(minutes[1]) : 0));
  }
  const bare = /^\s*(\d+)\s*$/.exec(value);
  return bare ? Number(bare[1]) : 0;
}

/** `"8 per store"` → 8. */
export function parseTemplateCapacity(raw?: string | null): number | null {
  const match = /\d+/.exec(String(raw || ''));
  const n = match ? Number(match[0]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Whether a template's free-text scope ("All dark stores", "DS-01, DS-02",
 * "Adyar", "Chennai") covers the given dark store.
 */
export function scopeCoversHub(scope: string | null | undefined, hub: HubDescriptor): boolean {
  const value = String(scope || '').trim().toLowerCase();
  if (!value || /^all\b/.test(value) || value === 'global') return true;

  const key = hub.warehouseKey.toLowerCase();
  const name = hub.name.toLowerCase();
  const address = hub.address.toLowerCase();
  const code = hub.code.toLowerCase();

  return value.split(/[,;/|]|\band\b/).map((t) => t.trim()).filter(Boolean).some((token) => {
    if (token === key || (code && token === code)) return true;
    const codeInToken = /\b([a-z]{1,4}-\d{1,4})\b/.exec(token)?.[1];
    if (codeInToken && code && codeInToken === code) return true;
    if (name && (name.includes(token) || token.includes(name))) return true;
    return token
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !GENERIC_SCOPE_WORDS.has(w))
      .some((w) => name.includes(w) || address.includes(w));
  });
}

function weekdayInHub(day: Date): number {
  return new Date(day.getTime() + HUB_OFFSET_MINUTES * 60000).getUTCDay();
}

async function describeHub(warehouseKey: string): Promise<HubDescriptor> {
  const location = (await PickerWorkLocation.findOne({ warehouseKey })
    .select('name address')
    .lean()) as { name?: string; address?: string } | null;
  const store = mongoose.isValidObjectId(warehouseKey)
    ? ((await Store.findById(warehouseKey).select('name address code').lean()) as
        { name?: string; address?: string; code?: string } | null)
    : ((await Store.findOne({ code: warehouseKey.toUpperCase() }).select('name address code').lean()) as
        { name?: string; address?: string; code?: string } | null);
  return {
    warehouseKey,
    name: location?.name || store?.name || '',
    address: [location?.address, store?.address].filter(Boolean).join(' '),
    code: store?.code || '',
  };
}

/** Drops the per-process generation throttle so a template change is materialised on the next read. */
export function invalidateTemplateShiftCache(): void {
  generatedAt.clear();
}

/** Ids of Picker templates currently marked Active on the dashboard. */
export async function activePickerTemplateIds(): Promise<Set<string>> {
  const rows = (await ShiftTemplate.find({ appliesTo: 'Picker', statusLabel: 'Active' })
    .select('_id')
    .lean()) as Array<{ _id: mongoose.Types.ObjectId }>;
  return new Set(rows.map((r) => String(r._id)));
}

/**
 * Makes sure every Active Picker template that covers `warehouseKey` has a
 * `PickerShift` slot for each matching day in `[from, from + days)`.
 * Failures are logged and swallowed: the picker still sees manually created slots.
 */
export async function ensureTemplateShiftsForHub(warehouseKey: string, from: Date, days: number): Promise<void> {
  const firstDay = hubDayStart(from);
  const cacheKey = `${warehouseKey}|${firstDay.toISOString()}|${days}`;
  const last = generatedAt.get(cacheKey);
  if (last && Date.now() - last < GENERATION_CACHE_MS) return;

  try {
    const templates = (await ShiftTemplate.find({ appliesTo: 'Picker', statusLabel: 'Active' }).lean()) as TemplateRow[];
    if (templates.length === 0) {
      generatedAt.set(cacheKey, Date.now());
      return;
    }
    const hub = await describeHub(warehouseKey);

    const ops: any[] = [];
    for (const template of templates) {
      if (!scopeCoversHub(template.scope, hub)) continue;
      const hours = parseTemplateHours(template.hours);
      const weekdays = parseTemplateDays(template.days);
      const capacity = parseTemplateCapacity(template.headcountTarget);
      if (!hours || !weekdays || !capacity) {
        logger.warn('[shift-template] skipped unparseable template', {
          templateId: String(template._id), hours: template.hours, days: template.days, headcount: template.headcountTarget,
        });
        continue;
      }
      for (let i = 0; i < days; i++) {
        const day = new Date(firstDay.getTime() + i * 86400000);
        if (!weekdays.has(weekdayInHub(day))) continue;
        ops.push({
          updateOne: {
            filter: { templateId: template._id, warehouseKey, date: day },
            update: {
              $setOnInsert: {
                templateId: template._id,
                warehouseKey,
                date: day,
                name: template.name,
                startTime: hours.startTime,
                endTime: hours.endTime,
                capacity,
                breakDuration: parseTemplateBreakMinutes(template.breakTime),
                workforceRole: 'picker',
                status: 'SCHEDULED',
                locationType: 'darkstore',
              },
            },
            upsert: true,
          },
        });
      }
    }

    if (ops.length > 0) {
      await PickerShift.bulkWrite(ops, { ordered: false }).catch((err: { code?: number; writeErrors?: unknown[] }) => {
        // A concurrent request inserted the same slot first; the unique index kept one row.
        const onlyDuplicates = err?.code === 11000
          || (Array.isArray(err?.writeErrors) && err.writeErrors.every((e: any) => e?.code === 11000));
        if (!onlyDuplicates) throw err;
      });
    }
    generatedAt.set(cacheKey, Date.now());
  } catch (err) {
    logger.error('[shift-template] slot generation failed', { warehouseKey, error: (err as Error).message });
  }
}
