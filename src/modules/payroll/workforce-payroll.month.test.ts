import { currentMonthKey, monthBounds, parseMonth } from './workforce-payroll.service';

describe('payroll month helpers (IST)', () => {
  it('derives the IST month, not the UTC one', () => {
    // 31 Oct 2026 20:00Z = 1 Nov 01:30 IST
    expect(currentMonthKey(new Date('2026-10-31T20:00:00Z'))).toBe('2026-11');
  });

  it('bounds a month at IST midnight and counts its days', () => {
    const { start, end, daysInMonth } = monthBounds('2026-02');
    expect(start.toISOString()).toBe('2026-01-31T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-02-28T18:30:00.000Z');
    expect(daysInMonth).toBe(28);
  });

  it('validates the month format', () => {
    expect(parseMonth('2026-07')).toBe('2026-07');
    expect(() => parseMonth('2026-13')).toThrow();
    expect(() => parseMonth('July')).toThrow();
  });
});
