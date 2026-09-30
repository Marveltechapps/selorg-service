import { computeWorkedTotals, scheduledMinutes } from './picker.attendance.service';
import { slotWindow } from './picker.shift.service';

/** Instant for a wall-clock time in the hub timezone (IST, UTC+5:30). */
const ist = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);

const DAY = { startTime: '08:00', endTime: '18:00' };
const NIGHT = { startTime: '18:00', endTime: '04:00' };

describe('scheduledMinutes', () => {
  it('handles same-day, overnight and 24-hour slots', () => {
    expect(scheduledMinutes(DAY)).toBe(600);
    expect(scheduledMinutes(NIGHT)).toBe(600);
    expect(scheduledMinutes({ startTime: '08:00', endTime: '08:00' })).toBe(1440);
  });
});

describe('computeWorkedTotals — worked time from actual timestamps', () => {
  it('normal shift: 08:07 → 17:42 is 9h35m, not the scheduled 10h', () => {
    const t = computeWorkedTotals(ist(2026, 9, 30, 8, 7), ist(2026, 9, 30, 17, 42), [], DAY);
    expect(t.totalWorkedMinutes).toBe(575);
    expect(t.overtimeMinutes).toBe(0);
    expect(t.status).toBe('present');
  });

  it('late check-in reduces worked time', () => {
    const t = computeWorkedTotals(ist(2026, 9, 30, 9, 30), ist(2026, 9, 30, 18, 0), [], DAY);
    expect(t.totalWorkedMinutes).toBe(510);
  });

  it('early checkout under half the slot is a half day', () => {
    const t = computeWorkedTotals(ist(2026, 9, 30, 8, 0), ist(2026, 9, 30, 12, 0), [], DAY);
    expect(t.totalWorkedMinutes).toBe(240);
    expect(t.status).toBe('half-day');
  });

  it('overtime is time beyond the scheduled length', () => {
    const t = computeWorkedTotals(ist(2026, 9, 30, 8, 0), ist(2026, 9, 30, 19, 30), [], DAY);
    expect(t.totalWorkedMinutes).toBe(690);
    expect(t.overtimeMinutes).toBe(90);
    expect(t.overtimeHours).toBe(1.5);
    expect(t.regularHours).toBe(10);
  });

  it('overnight shift crossing midnight: 18:10 → 04:00 next day', () => {
    const t = computeWorkedTotals(ist(2026, 9, 30, 18, 10), ist(2026, 10, 1, 4, 0), [], NIGHT);
    expect(t.totalWorkedMinutes).toBe(590);
    expect(t.status).toBe('present');
  });

  it('subtracts breaks and closes a break still open at checkout', () => {
    const t = computeWorkedTotals(
      ist(2026, 9, 30, 8, 0),
      ist(2026, 9, 30, 18, 0),
      [
        { startTime: ist(2026, 9, 30, 12, 0), endTime: ist(2026, 9, 30, 12, 30) },
        { startTime: ist(2026, 9, 30, 17, 45) },
      ],
      DAY,
    );
    expect(t.totalWorkedMinutes).toBe(600 - 30 - 15);
    expect(t.breaks[1].endTime).toEqual(ist(2026, 9, 30, 18, 0));
  });
});

describe('automatic checkout instant = slot end (overnight / 24h aware)', () => {
  it('overnight slot ends on the next hub day', () => {
    const w = slotWindow({ ...NIGHT, date: ist(2026, 9, 30) }, null);
    expect(w?.endAt).toEqual(ist(2026, 10, 1, 4, 0));
    const t = computeWorkedTotals(ist(2026, 9, 30, 18, 10), w!.endAt, [], NIGHT);
    expect(t.totalWorkedMinutes).toBe(590);
  });

  it('24-hour slot can be started any time in its window and closes 24h after its start', () => {
    const shift = { startTime: '08:00', endTime: '08:00', date: ist(2026, 9, 30) };
    const w = slotWindow(shift, null);
    expect(w?.startAt).toEqual(ist(2026, 9, 30, 8, 0));
    expect(w?.endAt).toEqual(ist(2026, 10, 1, 8, 0));
    const t = computeWorkedTotals(ist(2026, 9, 30, 21, 15), w!.endAt, [], shift);
    expect(t.totalWorkedMinutes).toBe(645);
  });
});
