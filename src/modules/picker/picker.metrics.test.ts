import { workedMinutesByDay, hubWeekStart } from './picker.metrics.service';
import { accuracyPercent, summarizePickTiming, resolvePickTimeSeconds } from '../hhd/hhd.metrics';

/** Instant for a wall-clock time in the hub timezone (IST, UTC+5:30). */
const ist = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);

const DAY = 86400000;

describe('hubWeekStart', () => {
  it('is Monday 00:00 IST for any day of the week', () => {
    expect(hubWeekStart(ist(2026, 9, 30, 20, 30))).toEqual(ist(2026, 9, 28));
    expect(hubWeekStart(ist(2026, 9, 28, 0, 5))).toEqual(ist(2026, 9, 28));
    expect(hubWeekStart(ist(2026, 10, 4, 23, 59))).toEqual(ist(2026, 9, 28));
  });

  it('uses the IST date, not the UTC date, just after IST midnight', () => {
    // 00:10 IST Monday is still Sunday in UTC.
    expect(hubWeekStart(ist(2026, 10, 5, 0, 10))).toEqual(ist(2026, 10, 5));
  });
});

describe('workedMinutesByDay — weekly hours from attendance', () => {
  const week = Array.from({ length: 7 }, (_, i) => new Date(ist(2026, 9, 28).getTime() + i * DAY));
  const now = ist(2026, 9, 30, 20, 30);

  it('uses stored worked minutes for a closed same-day record', () => {
    const mins = workedMinutesByDay(
      [{ punchIn: ist(2026, 9, 30, 15, 50), punchOut: ist(2026, 9, 30, 18, 0), totalWorkedMinutes: 129 }],
      week,
      now,
    );
    expect(mins).toEqual([0, 0, 129, 0, 0, 0, 0]);
  });

  it('counts an open shift up to now', () => {
    const mins = workedMinutesByDay([{ punchIn: ist(2026, 9, 30, 18, 15), punchOut: null, totalWorkedMinutes: 0 }], week, now);
    expect(mins[2]).toBe(135);
  });

  it('splits an overnight shift across the two days it covers', () => {
    const mins = workedMinutesByDay(
      [{ punchIn: ist(2026, 9, 28, 22, 0), punchOut: ist(2026, 9, 29, 6, 0), totalWorkedMinutes: 480 }],
      week,
      now,
    );
    expect(mins.slice(0, 2)).toEqual([120, 360]);
  });

  it('only counts the part of a record that falls inside the week', () => {
    const mins = workedMinutesByDay(
      [{ punchIn: ist(2026, 9, 26, 19, 18), punchOut: ist(2026, 9, 29, 21, 49), totalWorkedMinutes: 4470 }],
      week,
      now,
    );
    expect(mins.slice(0, 3)).toEqual([1440, 1309, 0]);
  });

  it('removes break time from the day the break fell in', () => {
    const mins = workedMinutesByDay(
      [{
        punchIn: ist(2026, 9, 28, 22, 0),
        punchOut: ist(2026, 9, 29, 6, 0),
        breaks: [{ startTime: ist(2026, 9, 29, 1, 0), endTime: ist(2026, 9, 29, 1, 30) }],
      }],
      week,
      now,
    );
    expect(mins.slice(0, 2)).toEqual([120, 330]);
  });

  it('returns zeros when there is no attendance', () => {
    expect(workedMinutesByDay([], week, now)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('HSD picking rules', () => {
  it('accuracy is correct units over correct + mis-scans + short picks; null without scans', () => {
    expect(accuracyPercent({ successfulUnits: 3, misScans: 2, shortPicks: 0 })).toBe(60);
    expect(accuracyPercent({ successfulUnits: 0, misScans: 0, shortPicks: 0 })).toBeNull();
    expect(accuracyPercent(undefined)).toBeNull();
  });

  it('pick time prefers stored seconds, then timestamps, then legacy minutes', () => {
    expect(resolvePickTimeSeconds({ pickTimeSeconds: 250 })).toBe(250);
    expect(resolvePickTimeSeconds({ startedAt: ist(2026, 9, 30, 10, 0), completedAt: ist(2026, 9, 30, 10, 4) })).toBe(240);
    expect(resolvePickTimeSeconds({ pickTime: 2.5 })).toBe(150);
    expect(resolvePickTimeSeconds({})).toBeNull();
  });

  it('speed is the share of timed orders picked within their target', () => {
    const s = summarizePickTiming([
      { pickTimeSeconds: 300, targetTime: 10 },
      { pickTimeSeconds: 900, targetTime: 10 },
      { pickTimeSeconds: 120 },
      {},
    ]);
    expect(s.timed).toBe(3);
    expect(s.slaEligible).toBe(2);
    expect(s.slaMet).toBe(1);
    expect(s.slaCompliance).toBe(50);
    expect(s.averagePickTimeSeconds).toBe(440);
  });

  it('has no speed score before any timed order', () => {
    expect(summarizePickTiming([]).slaCompliance).toBeNull();
    expect(summarizePickTiming([]).averagePickTimeSeconds).toBeNull();
  });
});
