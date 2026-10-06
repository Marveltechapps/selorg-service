import { z } from 'zod';

export const MAX_TEMPLATE_DATES = 90;
const DAY = /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const text = (label: string, min: number, max: number) =>
  z
    .string({ required_error: `${label} is required` })
    .trim()
    .min(min, min === 1 ? `${label} is required` : `${label} must be at least ${min} characters`)
    .max(max, `${label} can be at most ${max} characters`);

/** `"6:00-14:00"`, `"06:00 – 14:00"` → `"06:00 – 14:00"`; overnight shifts allowed. */
const hours = z
  .string({ required_error: 'Hours are required' })
  .trim()
  .transform((v, ctx) => {
    const m = v.match(/^(\d{1,2}):(\d{2})\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2})$/i);
    const valid = m && Number(m[1]) < 24 && Number(m[2]) < 60 && Number(m[3]) < 24 && Number(m[4]) < 60;
    if (!m || !valid) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Hours must look like 06:00 – 14:00 (24-hour clock)' });
      return z.NEVER;
    }
    const start = `${m[1].padStart(2, '0')}:${m[2]}`;
    const end = `${m[3].padStart(2, '0')}:${m[4]}`;
    if (start === end) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Shift start and end cannot be the same time' });
      return z.NEVER;
    }
    return `${start} – ${end}`;
  });

/** Weekly pattern the slot sync can read; it treats unreadable text as every day, so reject it here. */
const days = text('Days', 3, 40).refine((v) => {
  const s = v.toLowerCase();
  if (s === 'selected dates' || /^(daily|every ?day|all days|weekdays?|weekends?)$/.test(s)) return true;
  return s.split(/[,/&]|\band\b/).every((part) => {
    const ends = part.split(/[-–—]|\bto\b/).map((p) => p.trim()).filter(Boolean);
    return ends.length >= 1 && ends.length <= 2 && ends.every((e) => DAY.test(e));
  });
}, 'Days must be like Mon–Sun, Mon–Fri, Sat, Sun, Weekdays or Daily');

const dates = z
  .array(z.string().trim().regex(DATE_KEY, 'Dates must be YYYY-MM-DD').refine((k) => !Number.isNaN(Date.parse(`${k}T00:00:00Z`)), 'Invalid date'))
  .max(MAX_TEMPLATE_DATES, `Pick at most ${MAX_TEMPLATE_DATES} dates`)
  .transform((list) => [...new Set(list)].sort());

const breakTime = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const m = v.match(/^(\d{1,3})\s*(m|min|mins|minutes)?$/i);
    if (!m || Number(m[1]) > 120) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Break must be 0–120 minutes, e.g. 30 min' });
      return z.NEVER;
    }
    return `${Number(m[1])} min`;
  });

const headcountTarget = text('Headcount target', 1, 40).refine((v) => {
  const n = Number(v.match(/^\d+/)?.[0]);
  return Number.isInteger(n) && n >= 1 && n <= 500;
}, 'Headcount target must start with a number from 1 to 500, e.g. 8 per store');

const fields = {
  name: text('Template name', 3, 60),
  hours,
  days: days.optional(),
  dates: dates.optional(),
  breakTime: breakTime.optional(),
  headcountTarget,
  scope: text('Scope', 2, 200).optional(),
};

export const createShiftTemplateSchema = z
  .object({ ...fields, appliesTo: z.literal('Picker', { errorMap: () => ({ message: 'Riders do not use shift templates. They work while the store is open.' }) }).optional(), statusLabel: z.enum(['Active', 'Draft']).optional() })
  .strict()
  .refine((v) => (v.dates?.length ?? 0) > 0 || (v.days && v.days.toLowerCase() !== 'selected dates'), { message: 'Pick at least one date, or a weekly pattern like Mon–Sun', path: ['dates'] });
export type CreateShiftTemplateInput = z.infer<typeof createShiftTemplateSchema>;

export const updateShiftTemplateSchema = z
  .object({
    name: fields.name.optional(),
    hours: hours.optional(),
    days: days.optional(),
    dates: dates.optional(),
    breakTime: breakTime.optional(),
    headcountTarget: headcountTarget.optional(),
    scope: fields.scope,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Change at least one field');
export type UpdateShiftTemplateInput = z.infer<typeof updateShiftTemplateSchema>;

export const templateIdParamsSchema = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid template id') });

/** Minutes between start and end, wrapping past midnight. */
export function shiftMinutes(range: string): number {
  const [a, b] = range.split('–').map((s) => s.trim());
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const diff = toMin(b) - toMin(a);
  return diff > 0 ? diff : diff + 1440;
}
