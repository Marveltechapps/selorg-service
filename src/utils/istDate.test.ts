/**
 * AUD-03: IST day boundaries must be stable under TZ=UTC and TZ=Asia/Kolkata.
 */
import {
  addIstDays,
  endOfIstDayExclusive,
  istDayKey,
  parseIstDateOnly,
  startOfIstDay,
  startOfIstMonth,
} from './istDate';

describe('AUD-03 IST day helpers', () => {
  // 00:30 IST on 30 Oct 2026 = 2026-10-29T19:00:00.000Z
  const ist0030Oct30 = new Date('2026-10-29T19:00:00.000Z');
  // Midnight IST 30 Oct = 2026-10-29T18:30:00.000Z
  const istMidnightOct30 = new Date('2026-10-29T18:30:00.000Z');
  // 23:30 IST on 29 Oct = still previous IST day
  const ist2330Oct29 = new Date('2026-10-29T18:00:00.000Z');

  it('startOfIstDay at 00:30 IST lands on that IST calendar day', () => {
    expect(startOfIstDay(ist0030Oct30).toISOString()).toBe(istMidnightOct30.toISOString());
    expect(istDayKey(ist0030Oct30)).toBe('2026-10-30');
  });

  it('does not roll 00:30 IST into the previous UTC calendar day window', () => {
    const start = startOfIstDay(ist0030Oct30);
    const end = endOfIstDayExclusive(ist0030Oct30);
    expect(ist0030Oct30.getTime()).toBeGreaterThanOrEqual(start.getTime());
    expect(ist0030Oct30.getTime()).toBeLessThan(end.getTime());
    expect(ist2330Oct29.getTime()).toBeLessThan(start.getTime());
  });

  it('handles month and year boundaries', () => {
    // 00:15 IST on 1 Jan 2027 = 2026-12-31T18:45:00Z
    const newYear = new Date('2026-12-31T18:45:00.000Z');
    expect(istDayKey(newYear)).toBe('2027-01-01');
    expect(startOfIstDay(newYear).toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(startOfIstMonth(newYear).toISOString()).toBe('2026-12-31T18:30:00.000Z');
  });

  it('parseIstDateOnly builds IST midnight independent of process TZ', () => {
    const d = parseIstDateOnly('2026-10-30');
    expect(d?.toISOString()).toBe('2026-10-29T18:30:00.000Z');
  });

  it('addIstDays steps whole IST calendar days', () => {
    const start = startOfIstDay(ist0030Oct30);
    expect(addIstDays(start, 1).toISOString()).toBe('2026-10-30T18:30:00.000Z');
  });
});
