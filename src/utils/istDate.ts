/**
 * IST (Asia/Kolkata, UTC+05:30) business-day helpers.
 * All day/month boundaries for analytics, cancellations, audits and ops KPIs
 * must use these helpers so results stay correct under TZ=UTC and TZ=Asia/Kolkata.
 */

export const BUSINESS_TZ = 'Asia/Kolkata';
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** Instant of 00:00:00.000 IST for the IST calendar day containing `ref`. */
export function startOfIstDay(ref: Date = new Date()): Date {
  const ist = new Date(ref.getTime() + IST_OFFSET_MS);
  const midnightIstAsUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
  return new Date(midnightIstAsUtc - IST_OFFSET_MS);
}

/** Instant of 23:59:59.999 IST for the IST calendar day containing `ref`. */
export function endOfIstDay(ref: Date = new Date()): Date {
  return new Date(startOfIstDay(ref).getTime() + DAY_MS - 1);
}

/** Exclusive end of the IST calendar day (next IST midnight). */
export function endOfIstDayExclusive(ref: Date = new Date()): Date {
  return new Date(startOfIstDay(ref).getTime() + DAY_MS);
}

/** Add whole IST calendar days to the start of `ref`'s IST day. */
export function addIstDays(ref: Date, days: number): Date {
  return new Date(startOfIstDay(ref).getTime() + days * DAY_MS);
}

/** Instant of 00:00:00.000 IST on the 1st of the IST month containing `ref`. */
export function startOfIstMonth(ref: Date = new Date()): Date {
  const ist = new Date(ref.getTime() + IST_OFFSET_MS);
  const midnightIstAsUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1);
  return new Date(midnightIstAsUtc - IST_OFFSET_MS);
}

/** YYYY-MM-DD for `ref` in Asia/Kolkata. */
export function istDayKey(ref: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(ref);
}

/** Parse a YYYY-MM-DD (or prefix thereof) as IST midnight. */
export function parseIstDateOnly(dateStr: string): Date | null {
  const match = String(dateStr || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const start = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00+05:30`);
  return Number.isNaN(start.getTime()) ? null : start;
}

/** Inclusive start + exclusive end for an IST YYYY-MM-DD key. */
export function istDayBoundsFromKey(ymd: string): { start: Date; endExclusive: Date } | null {
  const start = parseIstDateOnly(ymd);
  if (!start) return null;
  return { start, endExclusive: new Date(start.getTime() + DAY_MS) };
}

/** Format a Date as YYYY-MM-DD in IST (stable under any process TZ). */
export function formatIstDateOnly(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return null;
  return istDayKey(dt);
}
