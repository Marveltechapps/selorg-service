import {
  attendanceBusinessDate,
  attendanceClassOf,
  classifyAttendance,
  computeOvertime,
  splitDaySessions,
  expectedPunchOutAt,
  sessionExpectedPunchOut,
  sessionScheduledMinutes,
  shiftDurationMinutes,
} from './picker.attendance.rules';

/** Instant for a wall-clock time in the hub timezone (IST, UTC+5:30). */
const ist = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);

const morning = { startTime: '06:00', endTime: '14:00' };
const night = { startTime: '18:00', endTime: '04:00' };

function expectedFor(shift: { startTime: string; endTime: string }, punchIn: Date) {
  return expectedPunchOutAt(punchIn, shiftDurationMinutes(shift));
}

describe('scheduled shift duration', () => {
  it('is end − start for a same-day shift', () => {
    expect(shiftDurationMinutes(morning)).toBe(480);
    expect(shiftDurationMinutes({ startTime: '09:30', endTime: '13:15' })).toBe(225);
  });

  it('rolls an earlier end into the next day for overnight shifts', () => {
    expect(shiftDurationMinutes(night)).toBe(600);
    expect(shiftDurationMinutes({ startTime: '22:00', endTime: '06:00' })).toBe(480);
  });

  it('treats equal start/end as a 24h shift and missing times as the configured fallback', () => {
    expect(shiftDurationMinutes({ startTime: '08:00', endTime: '08:00' })).toBe(1440);
    expect(shiftDurationMinutes(null, 540)).toBe(540);
    expect(shiftDurationMinutes({ startTime: 'bad', endTime: '10:00' }, 300)).toBe(300);
  });
});

describe('expected punch-out = actual punch-in + scheduled duration', () => {
  it('Test 1: 06:00–14:00, punch-in 06:10 → 14:10', () => {
    expect(expectedFor(morning, ist(2026, 10, 2, 6, 10))).toEqual(ist(2026, 10, 2, 14, 10));
  });

  it('on-time punch-in 06:00 → 14:00', () => {
    expect(expectedFor(morning, ist(2026, 10, 2, 6, 0))).toEqual(ist(2026, 10, 2, 14, 0));
  });

  it('late punch-in 07:00 → 15:00 (duration is not reduced)', () => {
    expect(expectedFor(morning, ist(2026, 10, 2, 7, 0))).toEqual(ist(2026, 10, 2, 15, 0));
  });

  it('early punch-in 05:50 → 13:50', () => {
    expect(expectedFor(morning, ist(2026, 10, 2, 5, 50))).toEqual(ist(2026, 10, 2, 13, 50));
  });

  it('Test 7: overnight 18:00–04:00, punch-in 18:25 → 04:25 next day', () => {
    expect(expectedFor(night, ist(2026, 10, 2, 18, 25))).toEqual(ist(2026, 10, 3, 4, 25));
  });

  it('overnight 18:00–04:00, punch-in 18:10 → 04:10 next day', () => {
    expect(expectedFor(night, ist(2026, 10, 2, 18, 10))).toEqual(ist(2026, 10, 3, 4, 10));
  });

  it('is independent of the server timezone (pure UTC instant arithmetic)', () => {
    const punchIn = new Date('2026-10-02T00:40:00.000Z'); // 06:10 IST
    expect(expectedFor(morning, punchIn).toISOString()).toBe('2026-10-02T08:40:00.000Z'); // 14:10 IST
  });
});

describe('session schedule snapshot', () => {
  it('uses the span stored at punch-in even if the shift is edited later', () => {
    const rec = { punchIn: ist(2026, 10, 2, 6, 10), expectedPunchOut: ist(2026, 10, 2, 14, 10) };
    const edited = { startTime: '06:00', endTime: '10:00' };
    expect(sessionScheduledMinutes(rec, edited)).toBe(480);
    expect(sessionExpectedPunchOut(rec, edited)).toEqual(ist(2026, 10, 2, 14, 10));
  });

  it('falls back to the shift times for sessions without a stored expected punch-out', () => {
    const rec = { punchIn: ist(2026, 10, 2, 18, 25), expectedPunchOut: null };
    expect(sessionScheduledMinutes(rec, night)).toBe(600);
    expect(sessionExpectedPunchOut(rec, night)).toEqual(ist(2026, 10, 3, 4, 25));
  });
});

describe('attendance classification (8-hour shift = 480 min)', () => {
  const cases: Array<[number, string]> = [
    [0, 'ABSENT'],
    [239, 'ABSENT'], // Test 2
    [240, 'HALF_DAY'], // Test 3 — exactly 50%
    [300, 'HALF_DAY'],
    [383, 'HALF_DAY'], // Test 4
    [384, 'FULL_DAY'], // Test 5 — exactly 80%
    [480, 'FULL_DAY'], // Test 6
    [540, 'FULL_DAY'],
  ];
  it.each(cases)('%i minutes → %s', (worked, expected) => {
    expect(classifyAttendance(worked, 480).attendanceStatus).toBe(expected);
  });

  it('does not round the percentage before applying thresholds', () => {
    // 10h shift: 299.9/600 would round to 50%, but 299 min is 49.83% → ABSENT.
    expect(classifyAttendance(299, 600).attendanceStatus).toBe('ABSENT');
    expect(classifyAttendance(300, 600).attendanceStatus).toBe('HALF_DAY');
    expect(classifyAttendance(479, 600).attendanceStatus).toBe('HALF_DAY');
    expect(classifyAttendance(480, 600).attendanceStatus).toBe('FULL_DAY');
    // 7h shift (420): 80% = 336 exactly; 335 stays HALF_DAY.
    expect(classifyAttendance(335, 420).attendanceStatus).toBe('HALF_DAY');
    expect(classifyAttendance(336, 420).attendanceStatus).toBe('FULL_DAY');
  });

  it('reports the unrounded percentage and maps to the stored status enum', () => {
    expect(classifyAttendance(420, 480)).toEqual({ attendanceStatus: 'FULL_DAY', status: 'present', workedPercentage: 87.5 });
    expect(classifyAttendance(383, 480).workedPercentage).toBeCloseTo(79.7916666, 5);
    expect(classifyAttendance(240, 480).status).toBe('half-day');
    expect(classifyAttendance(100, 480).status).toBe('absent');
  });

  it('maps stored statuses back to the API class', () => {
    expect(attendanceClassOf('present')).toBe('FULL_DAY');
    expect(attendanceClassOf('half-day')).toBe('HALF_DAY');
    expect(attendanceClassOf('absent')).toBe('ABSENT');
    expect(attendanceClassOf('ON_DUTY')).toBeNull();
  });
});

describe('daily regular / overtime split across same-day shifts', () => {
  const REG = 480;
  const GRACE = 10;
  const live = (...worked: number[]) => splitDaySessions(worked.map((w) => ({ workedMinutes: w })), REG, GRACE);

  it('Test 1: 8h + 4h ? 8h regular, 4h OT', () => {
    const d = live(480, 240);
    expect(d).toMatchObject({ regularMinutes: 480, overtimeMinutes: 240, workedMinutes: 720 });
    expect(d.sessions[1]).toEqual({ workedMinutes: 240, regularMinutes: 0, overtimeMinutes: 240 });
  });

  it('Test 2: 6h + 5h ? 2h of the second shift is regular, 3h OT', () => {
    const d = live(360, 300);
    expect(d).toMatchObject({ regularMinutes: 480, overtimeMinutes: 180 });
    expect(d.sessions[1]).toEqual({ workedMinutes: 300, regularMinutes: 120, overtimeMinutes: 180 });
  });

  it('Test 3: 8h30 first shift ? 30m OT, then +2h ? 2h30 OT', () => {
    expect(live(510)).toMatchObject({ regularMinutes: 480, overtimeMinutes: 30 });
    expect(live(510, 120)).toMatchObject({ regularMinutes: 480, overtimeMinutes: 150 });
  });

  it('Test 4: one 8h shift ? no OT', () => {
    expect(live(480)).toMatchObject({ regularMinutes: 480, overtimeMinutes: 0 });
  });

  it('Test 5: 8h + 2h30 ? 2h30 OT', () => {
    expect(live(480, 150)).toMatchObject({ regularMinutes: 480, overtimeMinutes: 150 });
  });

  it('Test 7: closed sessions keep their stored OT, so recomputing the day never changes it', () => {
    const stored = [{ workedMinutes: 480, storedOvertimeMinutes: 0 }, { workedMinutes: 240, storedOvertimeMinutes: 240 }];
    const a = splitDaySessions(stored, REG, GRACE);
    const b = splitDaySessions(stored, REG, GRACE);
    expect(a).toEqual(b);
    expect(a.overtimeMinutes).toBe(240);
  });

  it('an open second session adds live OT on top of the closed first one', () => {
    const d = splitDaySessions([{ workedMinutes: 480, storedOvertimeMinutes: 0 }, { workedMinutes: 95 }], REG, GRACE);
    expect(d.sessions[1].overtimeMinutes).toBe(95);
  });

  it('keeps the existing OT grace: extra time within grace is not OT', () => {
    expect(computeOvertime(488, REG, GRACE)).toBe(0);
    expect(computeOvertime(491, REG, GRACE)).toBe(11);
    expect(live(485)).toMatchObject({ overtimeMinutes: 0 });
  });
});

describe('attendanceBusinessDate', () => {
  it('prefers the stored value, then the booked shift date, then the punch-in day (hub timezone)', () => {
    expect(attendanceBusinessDate({ businessDate: '2026-10-01', punchIn: ist(2026, 10, 2, 1, 0) })).toBe('2026-10-01');
    // Test 6 / overnight: a shift booked for 2 Oct that runs past midnight stays on 2 Oct.
    expect(attendanceBusinessDate({ punchIn: ist(2026, 10, 3, 0, 30) }, { date: ist(2026, 10, 2) })).toBe('2026-10-02');
    expect(attendanceBusinessDate({ punchIn: ist(2026, 10, 2, 23, 50) })).toBe('2026-10-02');
    expect(attendanceBusinessDate({ punchIn: ist(2026, 10, 3, 0, 10) })).toBe('2026-10-03');
  });
});
