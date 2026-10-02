import { AppError } from '../../utils/AppError';
import { hubDayEnd, hubDayStart, hubMonthBounds, hubWeekBounds, parseHubDate } from './picker.format';

/**
 * Picker performance from HSD completion records (`hhd_completed_orders`).
 * A record is written once per order at handover (upsert on the unique
 * `orderId`) and carries the HSD user who held the order when it completed,
 * so completion credit goes to whoever actually finished it — a picker the
 * order was taken away from gets none.
 */

export type PerformancePeriodKey = 'today' | 'week' | 'month' | 'custom';

export interface PerformancePeriod {
  key: PerformancePeriodKey;
  from: Date;
  to: Date;
  label: string;
}

export interface CompletionRow {
  orderId: string;
  userId: unknown;
  status?: string | null;
  assignedAt?: Date | string | null;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  pickTimeSeconds?: number | null;
  pickTime?: number | null;
  unitCount?: number | null;
  itemCount?: number | null;
}

export interface CompletedOrderStat {
  orderId: string;
  assignedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date;
  /** Null when the record has no usable duration; such orders are counted but not timed. */
  durationSeconds: number | null;
  units: number;
}

export interface CompletionSummary {
  completedOrders: number;
  timedOrders: number;
  totalPickSeconds: number;
  /** `totalPickSeconds ÷ timedOrders`; null when no order has a duration. */
  averagePickSeconds: number | null;
  units: number;
  orders: CompletedOrderStat[];
}

export const COMPLETED_ORDER_STATUSES = ['completed', 'handed_off'];
const MAX_CUSTOM_RANGE_DAYS = 366;

function toDate(v: Date | string | null | undefined): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Pick duration of one order, using the HSD's existing definition: the
 * `pickTimeSeconds` stored at handover (picking start → completion), else the
 * `startedAt` → `completedAt` span, else legacy `pickTime` minutes.
 */
export function orderPickSeconds(o: CompletionRow): number | null {
  if (Number(o.pickTimeSeconds) > 0) return Math.round(Number(o.pickTimeSeconds));
  const started = toDate(o.startedAt);
  const completed = toDate(o.completedAt);
  if (started && completed) {
    const secs = Math.round((completed.getTime() - started.getTime()) / 1000);
    if (secs > 0) return secs;
  }
  if (Number(o.pickTime) > 0) return Math.round(Number(o.pickTime) * 60);
  return null;
}

/**
 * This HSD user's completed orders inside the period (by `completedAt`, hub
 * timezone bounds), one entry per `orderId`, newest first, with totals.
 */
export function summarizeCompletedOrders(
  rows: CompletionRow[],
  hhdUserId: unknown,
  period: { from: Date; to: Date },
): CompletionSummary {
  const byOrder = new Map<string, CompletedOrderStat>();
  if (hhdUserId != null) {
    for (const r of rows) {
      if (String(r.userId) !== String(hhdUserId)) continue;
      if (!COMPLETED_ORDER_STATUSES.includes(String(r.status ?? 'completed'))) continue;
      const completedAt = toDate(r.completedAt);
      if (!completedAt || completedAt < period.from || completedAt > period.to) continue;
      const key = String(r.orderId);
      const prev = byOrder.get(key);
      if (prev && prev.completedAt <= completedAt) continue;
      byOrder.set(key, {
        orderId: key,
        assignedAt: toDate(r.assignedAt),
        startedAt: toDate(r.startedAt),
        completedAt,
        durationSeconds: orderPickSeconds(r),
        units: Number(r.unitCount ?? r.itemCount ?? 0) || 0,
      });
    }
  }
  const orders = [...byOrder.values()].sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());
  const timed = orders.filter((o) => o.durationSeconds != null);
  const totalPickSeconds = timed.reduce((s, o) => s + (o.durationSeconds as number), 0);
  return {
    completedOrders: orders.length,
    timedOrders: timed.length,
    totalPickSeconds,
    averagePickSeconds: timed.length > 0 ? totalPickSeconds / timed.length : null,
    units: orders.reduce((s, o) => s + o.units, 0),
    orders,
  };
}

/** Completed orders per worked hour; null without worked time (no divide-by-zero). */
export function ordersPerHour(completedOrders: number, workedMinutes: number): number | null {
  if (!(workedMinutes > 0)) return null;
  return completedOrders / (workedMinutes / 60);
}

/** `1h 05m` / `11m 40s` / `45s`. */
export function pickDurationLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/** `period=today|week|month` (hub timezone), or `period=custom&from=YYYY-MM-DD&to=YYYY-MM-DD`. */
export function resolvePerformancePeriod(
  query: { period?: unknown; from?: unknown; to?: unknown } = {},
  now: Date = new Date(),
): PerformancePeriod {
  const key = String(query.period || (query.from || query.to ? 'custom' : 'today')).toLowerCase();
  if (key === 'week') return { key, ...hubWeekBounds(now), label: 'This week' };
  if (key === 'month') return { key, ...hubMonthBounds(now), label: 'This month' };
  if (key === 'custom') {
    const fromDay = parseHubDate(String(query.from || ''));
    const toDay = parseHubDate(String(query.to || ''));
    if (!fromDay || !toDay) {
      throw AppError.validation('from and to must be YYYY-MM-DD', [{ field: 'from', message: 'Must be YYYY-MM-DD' }]);
    }
    const from = hubDayStart(fromDay);
    const to = hubDayEnd(toDay);
    if (from > to) throw AppError.validation('from must be on or before to', [{ field: 'from', message: 'Must be on or before to' }]);
    if ((to.getTime() - from.getTime()) / 86400000 > MAX_CUSTOM_RANGE_DAYS) {
      throw AppError.validation(`Range cannot exceed ${MAX_CUSTOM_RANGE_DAYS} days`, [{ field: 'to', message: 'Range too long' }]);
    }
    return { key: 'custom', from, to, label: `${String(query.from)} – ${String(query.to)}` };
  }
  if (key !== 'today') {
    throw AppError.validation('period must be today, week, month or custom', [{ field: 'period', message: 'Invalid period' }]);
  }
  return { key: 'today', from: hubDayStart(now), to: hubDayEnd(now), label: 'Today' };
}
