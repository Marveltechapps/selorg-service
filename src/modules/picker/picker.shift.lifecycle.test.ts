import {
  assertShiftStartWindow,
  bookingShiftStatus,
  shiftStartWindow,
  shiftStatusFor,
  slotLifecycleStatus,
} from './picker.shift.service';
import { parseHubDate } from './picker.format';
import { PickerShift } from './picker.models';

/** Instant for a wall-clock time in the hub timezone (IST, UTC+5:30). */
const ist = (y: number, m: number, d: number, h = 0, mi = 0, s = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi, s) - 330 * 60000);

const day = parseHubDate('2026-10-01') as Date;
const evening = { name: 'Evening', date: day, startTime: '17:00', endTime: '22:00', status: 'SCHEDULED' };
const booked = { status: 'ASSIGNED' };

function statusAt(assignment: { status: string }, shift: any, now: Date) {
  return shiftStatusFor({ ...assignment, shiftId: shift }, now);
}

describe('booking status (BOOKED → ACTIVE → STARTED → COMPLETED)', () => {
  it('a 5:00 PM shift booked at 4:55 PM stays BOOKED until 5:00 PM', () => {
    expect(statusAt(booked, evening, ist(2026, 10, 1, 16, 55))).toBe('BOOKED');
    expect(statusAt(booked, evening, ist(2026, 10, 1, 16, 59, 59))).toBe('BOOKED');
  });

  it('becomes ACTIVE exactly at the scheduled start and stays ACTIVE after it', () => {
    expect(statusAt(booked, evening, ist(2026, 10, 1, 17, 0, 0))).toBe('ACTIVE');
    expect(statusAt(booked, evening, ist(2026, 10, 1, 17, 1))).toBe('ACTIVE');
  });

  it('an unstarted booking expires at the scheduled end', () => {
    expect(statusAt(booked, evening, ist(2026, 10, 1, 22))).toBe('EXPIRED');
  });

  it('STARTED / COMPLETED come only from the stored assignment, not the clock', () => {
    expect(statusAt({ status: 'STARTED' }, evening, ist(2026, 10, 1, 17, 30))).toBe('STARTED');
    expect(statusAt({ status: 'COMPLETED' }, evening, ist(2026, 10, 1, 23))).toBe('COMPLETED');
  });

  it('cancelled bookings have no status', () => {
    expect(statusAt({ status: 'CANCELLED' }, evening, ist(2026, 10, 1, 17, 30))).toBeNull();
  });

  it('only the shift whose start has arrived turns ACTIVE (same day and other days)', () => {
    const morning = { ...evening, startTime: '09:00', endTime: '13:00' };
    const sixPm = { ...evening, startTime: '18:00', endTime: '23:00' };
    const tomorrow = { ...evening, date: parseHubDate('2026-10-02') };
    const now = ist(2026, 10, 1, 17, 0);
    expect(statusAt(booked, morning, now)).toBe('EXPIRED');
    expect(statusAt(booked, evening, now)).toBe('ACTIVE');
    expect(statusAt(booked, sixPm, now)).toBe('BOOKED');
    expect(statusAt(booked, tomorrow, now)).toBe('BOOKED');
  });

  it('starting in 1 hour / 5 minutes is BOOKED; already passed is ACTIVE', () => {
    expect(statusAt(booked, evening, ist(2026, 10, 1, 16, 0))).toBe('BOOKED');
    expect(statusAt(booked, evening, ist(2026, 10, 1, 16, 55))).toBe('BOOKED');
    expect(statusAt(booked, evening, ist(2026, 10, 1, 19, 0))).toBe('ACTIVE');
  });
});

describe('timezone and date handling', () => {
  it('compares absolute instants in IST, not raw "5:00 PM" strings or UTC wall time', () => {
    const { startAt, endAt } = shiftStartWindow(evening, ist(2026, 10, 1, 12));
    expect(startAt?.toISOString()).toBe('2026-10-01T11:30:00.000Z');
    expect(endAt?.toISOString()).toBe('2026-10-01T16:30:00.000Z');
  });

  it('an IST-early-morning shift is on the right calendar day (UTC is still the previous day)', () => {
    const early = { ...evening, startTime: '02:00', endTime: '06:00' };
    expect(shiftStartWindow(early).startAt?.toISOString()).toBe('2026-09-30T20:30:00.000Z');
    expect(statusAt(booked, early, ist(2026, 10, 1, 1, 59))).toBe('BOOKED');
    expect(statusAt(booked, early, ist(2026, 10, 1, 2, 0))).toBe('ACTIVE');
  });

  it('an overnight 10 PM → 6 AM shift stays ACTIVE past midnight', () => {
    const night = { ...evening, startTime: '22:00', endTime: '06:00' };
    expect(statusAt(booked, night, ist(2026, 10, 1, 21, 59))).toBe('BOOKED');
    expect(statusAt(booked, night, ist(2026, 10, 2, 3, 0))).toBe('ACTIVE');
    expect(statusAt(booked, night, ist(2026, 10, 2, 6, 0))).toBe('EXPIRED');
  });
});

describe('start guard', () => {
  it('rejects starting before the scheduled start and after the end', () => {
    expect(() => assertShiftStartWindow(evening, ist(2026, 10, 1, 16, 59))).toThrow(/starts at 5:00 PM/);
    expect(() => assertShiftStartWindow(evening, ist(2026, 10, 1, 17, 0))).not.toThrow();
    expect(() => assertShiftStartWindow(evening, ist(2026, 10, 1, 22, 0))).toThrow(/already ended/);
  });

  // Root cause of "booking starts the shift immediately": populated slots are
  // Mongoose documents, and spreading one dropped startTime / endTime.
  it('applies to hydrated (populated) Mongoose documents, not just lean objects', () => {
    const doc = new PickerShift(evening);
    expect(shiftStartWindow(doc as any).startAt?.toISOString()).toBe('2026-10-01T11:30:00.000Z');
    expect(() => assertShiftStartWindow(doc as any, ist(2026, 10, 1, 16, 55))).toThrow(/starts at 5:00 PM/);
    expect(shiftStatusFor({ status: 'ASSIGNED', shiftId: doc }, ist(2026, 10, 1, 16, 55))).toBe('BOOKED');
    expect(slotLifecycleStatus(doc, ist(2026, 10, 1, 16, 55))?.status).toBe('SCHEDULED');
  });
});

describe('slot lifecycle persisted by the sweep', () => {
  it('SCHEDULED before start, ACTIVE during, COMPLETED after end', () => {
    expect(slotLifecycleStatus(evening, ist(2026, 10, 1, 16, 59))?.status).toBe('SCHEDULED');
    expect(slotLifecycleStatus(evening, ist(2026, 10, 1, 17))?.status).toBe('ACTIVE');
    expect(slotLifecycleStatus(evening, ist(2026, 10, 1, 22))?.status).toBe('COMPLETED');
  });

  it('leaves cancelled and undated (legacy recurring) slots alone', () => {
    expect(slotLifecycleStatus({ ...evening, status: 'CANCELLED' }, ist(2026, 10, 1, 17))).toBeNull();
    expect(slotLifecycleStatus({ ...evening, date: null }, ist(2026, 10, 1, 17))).toBeNull();
  });

  it('a slot without a valid start time is never ACTIVE and cannot be started', () => {
    expect(bookingShiftStatus(booked, { startAt: null, endAt: null }, Date.now())).toBe('BOOKED');
    expect(() => assertShiftStartWindow({ ...evening, startTime: 'TBD' }, ist(2026, 10, 1, 18))).toThrow(/no valid start time/);
  });
});
