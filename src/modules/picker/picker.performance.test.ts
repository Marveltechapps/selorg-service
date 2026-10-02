import {
  orderPickSeconds, ordersPerHour, pickDurationLabel, resolvePerformancePeriod, summarizeCompletedOrders,
  type CompletionRow,
} from './picker.performance';

const A = '65f000000000000000000001';
const B = '65f000000000000000000002';
const IST = '+05:30';
const at = (hhmm: string, day = '2026-10-02') => new Date(`${day}T${hhmm}:00${IST}`);
const today = { from: at('00:00'), to: new Date(at('00:00', '2026-10-03').getTime() - 1) };

function row(orderId: string, userId: string, start: string, end: string, extra: Partial<CompletionRow> = {}): CompletionRow {
  return { orderId, userId, status: 'completed', startedAt: at(start), completedAt: at(end), unitCount: 2, ...extra };
}

describe('summarizeCompletedOrders', () => {
  it('counts five completed orders for the picker', () => {
    const rows = [1, 2, 3, 4, 5].map((i) => row(`ORD-${i}`, A, '10:00', `10:1${i}`));
    expect(summarizeCompletedOrders(rows, A, today).completedOrders).toBe(5);
  });

  it('keeps pickers separate', () => {
    const rows = [
      row('A1', A, '09:00', '09:10'), row('A2', A, '09:20', '09:30'),
      row('B1', B, '09:00', '09:10'), row('B2', B, '09:20', '09:30'), row('B3', B, '09:40', '09:50'),
    ];
    expect(summarizeCompletedOrders(rows, A, today).completedOrders).toBe(2);
    expect(summarizeCompletedOrders(rows, B, today).completedOrders).toBe(3);
  });

  it('credits a reassigned order only to the picker who completed it', () => {
    // The completion record is upserted on orderId and carries the HSD user holding the order at completion.
    const rows = [row('R1', B, '11:00', '11:12', { assignedAt: at('10:50') })];
    expect(summarizeCompletedOrders(rows, A, today).completedOrders).toBe(0);
    expect(summarizeCompletedOrders(rows, B, today).completedOrders).toBe(1);
  });

  it('times an order from pick start to completion', () => {
    const s = summarizeCompletedOrders([row('T1', A, '10:05', '10:15', { assignedAt: at('09:58') })], A, today);
    expect(s.orders[0].durationSeconds).toBe(600);
    expect(s.totalPickSeconds / 60).toBe(10);
  });

  it('totals and averages durations', () => {
    const rows = [row('D1', A, '10:00', '10:10'), row('D2', A, '11:00', '11:15'), row('D3', A, '12:00', '12:20')];
    const s = summarizeCompletedOrders(rows, A, today);
    expect(s.totalPickSeconds / 60).toBe(45);
    expect((s.averagePickSeconds as number) / 60).toBe(15);
  });

  it('returns zero and no average when there are no orders', () => {
    const s = summarizeCompletedOrders([], A, today);
    expect(s.completedOrders).toBe(0);
    expect(s.totalPickSeconds).toBe(0);
    expect(s.averagePickSeconds).toBeNull();
    expect(ordersPerHour(0, 0)).toBeNull();
    expect(ordersPerHour(3, 0)).toBeNull();
  });

  it('counts a duplicated completion once', () => {
    const rows = [row('DUP', A, '10:00', '10:10'), row('DUP', A, '10:00', '10:11')];
    const s = summarizeCompletedOrders(rows, A, today);
    expect(s.completedOrders).toBe(1);
    expect(s.totalPickSeconds).toBe(600);
  });

  it('filters by completion date', () => {
    const rows = [
      row('Y1', A, '23:40', '23:55', { startedAt: at('23:40', '2026-10-01'), completedAt: at('23:55', '2026-10-01') }),
      row('T1', A, '08:00', '08:10'),
      row('N1', A, '08:00', '08:10', { startedAt: at('08:00', '2026-10-03'), completedAt: at('08:10', '2026-10-03') }),
    ];
    const s = summarizeCompletedOrders(rows, A, today);
    expect(s.orders.map((o) => o.orderId)).toEqual(['T1']);
  });

  it('ignores records that are not in a completed status', () => {
    const rows = [row('C1', A, '10:00', '10:10'), row('X1', A, '10:00', '10:10', { status: 'cancelled' })];
    expect(summarizeCompletedOrders(rows, A, today).completedOrders).toBe(1);
  });

  it('counts but does not time an order without a usable duration', () => {
    const rows = [row('U1', A, '10:00', '10:10'), { orderId: 'U2', userId: A, status: 'completed', completedAt: at('10:30') }];
    const s = summarizeCompletedOrders(rows, A, today);
    expect(s.completedOrders).toBe(2);
    expect(s.timedOrders).toBe(1);
    expect(s.averagePickSeconds).toBe(600);
  });

  it('returns nothing for a picker without a linked HSD user', () => {
    expect(summarizeCompletedOrders([row('Z1', A, '10:00', '10:10')], null, today).completedOrders).toBe(0);
  });
});

describe('orderPickSeconds', () => {
  it('prefers the stored pickTimeSeconds, then the start→completion span, then legacy minutes', () => {
    expect(orderPickSeconds({ orderId: 'a', userId: A, pickTimeSeconds: 700, startedAt: at('10:00'), completedAt: at('10:10') })).toBe(700);
    expect(orderPickSeconds({ orderId: 'b', userId: A, startedAt: at('10:00'), completedAt: at('10:10') })).toBe(600);
    expect(orderPickSeconds({ orderId: 'c', userId: A, pickTime: 4 })).toBe(240);
    expect(orderPickSeconds({ orderId: 'd', userId: A, completedAt: at('10:10') })).toBeNull();
  });
});

describe('ordersPerHour', () => {
  it('divides completed orders by worked hours', () => {
    expect(ordersPerHour(12, 240)).toBe(3);
  });
});

describe('resolvePerformancePeriod', () => {
  const now = at('15:30');

  it('uses hub-timezone day, week and month bounds', () => {
    expect(resolvePerformancePeriod({}, now)).toMatchObject({ key: 'today', from: today.from, to: today.to });
    const week = resolvePerformancePeriod({ period: 'week' }, now);
    expect(week.from).toEqual(at('00:00', '2026-09-28'));
    const month = resolvePerformancePeriod({ period: 'month' }, now);
    expect(month.from).toEqual(at('00:00', '2026-10-01'));
  });

  it('accepts a custom range and rejects invalid ones', () => {
    const p = resolvePerformancePeriod({ period: 'custom', from: '2026-09-01', to: '2026-09-30' }, now);
    expect(p.from).toEqual(at('00:00', '2026-09-01'));
    expect(p.to).toEqual(new Date(at('00:00', '2026-10-01').getTime() - 1));
    expect(() => resolvePerformancePeriod({ period: 'custom', from: '2026-09-30', to: '2026-09-01' }, now)).toThrow();
    expect(() => resolvePerformancePeriod({ period: 'custom', from: 'bad', to: '2026-09-01' }, now)).toThrow();
    expect(() => resolvePerformancePeriod({ period: 'yearly' }, now)).toThrow();
  });
});

describe('pickDurationLabel', () => {
  it('formats durations', () => {
    expect(pickDurationLabel(45)).toBe('45s');
    expect(pickDurationLabel(700)).toBe('11m 40s');
    expect(pickDurationLabel(3900)).toBe('1h 05m');
  });
});
