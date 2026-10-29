import mongoose from 'mongoose';

/**
 * Exercises the real punch-out / auto-checkout code against an in-memory
 * stand-in for the picker collections, so the conditional close and the
 * overtime credit are checked end to end without a database.
 */

type Row = Record<string, any>;

const mockDb: { attendance: Row[]; shifts: Row[]; transactions: Row[]; closeWrites: number } = {
  attendance: [],
  shifts: [],
  transactions: [],
  closeWrites: 0,
};

function mockEq(value: any, cond: any): boolean {
  if (cond === null) return value == null;
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  return String(value) === String(cond);
}

function mockMatches(row: Row, query: Row): boolean {
  return Object.entries(query).every(([key, cond]) => {
    if (key === '$or') return (cond as Row[]).some((q) => mockMatches(row, q));
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !mongoose.isValidObjectId(cond)) {
      return Object.entries(cond).every(([op, arg]: [string, any]) => {
        const t = (v: any) => (v instanceof Date ? v.getTime() : v);
        if (op === '$lte') return value != null && t(value) <= t(arg);
        if (op === '$gte') return value != null && t(value) >= t(arg);
        if (op === '$ne') return !mockEq(value, arg);
        if (op === '$in') return (arg as any[]).some((a) => mockEq(value, a));
        throw new Error(`unsupported operator ${op}`);
      });
    }
    return mockEq(value, cond);
  });
}

function mockQuery<T>(result: T) {
  const q: any = {
    sort: () => q, limit: () => q, select: () => q, populate: () => q,
    lean: () => Promise.resolve(result),
    exec: () => Promise.resolve(result),
    then: (res: any, rej: any) => Promise.resolve(result).then(res, rej),
  };
  return q;
}

function mockDoc(row: Row) {
  const copy: Row = { ...row, breaks: (row.breaks || []).map((b: Row) => ({ ...b })) };
  copy.toObject = () => {
    const rest = { ...copy };
    delete rest.toObject;
    return rest;
  };
  return copy;
}

jest.mock('./picker.models', () => ({
  PickerAttendance: {
    find: (q: Row) => mockQuery(mockDb.attendance.filter((r) => mockMatches(r, q)).map((r) => ({ ...r }))),
    findOne: (q: Row) => {
      const row = mockDb.attendance.find((r) => mockMatches(r, q));
      return mockQuery(row ? mockDoc(row) : null);
    },
    findById: (id: unknown) => {
      const row = mockDb.attendance.find((r) => String(r._id) === String(id));
      return mockQuery(row ? mockDoc(row) : null);
    },
    updateOne: async (filter: Row, update: { $set: Row }) => {
      const row = mockDb.attendance.find((r) => mockMatches(r, filter));
      if (!row) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(row, update.$set);
      mockDb.closeWrites += 1;
      return { matchedCount: 1, modifiedCount: 1 };
    },
  },
  PickerShift: {
    find: (q: Row) => mockQuery(mockDb.shifts.filter((s) => mockMatches(s, q))),
    findById: (id: unknown) => mockQuery(mockDb.shifts.find((s) => String(s._id) === String(id)) || null),
  },
  PickerUser: {
    find: () => mockQuery([]),
    findById: () => mockQuery({ currentLocationId: null, hhdUserId: null }),
    updateOne: async () => ({ matchedCount: 1 }),
  },
  PickerShiftAssignment: { updateMany: async () => ({ matchedCount: 1 }) },
  PickerSlaConfig: { findOne: () => mockQuery(null) },
  PickerTransaction: {
    exists: async (q: Row) => (mockDb.transactions.some((t) => String(t.referenceId) === String(q.referenceId)) ? { _id: 1 } : null),
  },
  pickerDisplayRole: () => 'Picker',
}));
jest.mock('./picker.service', () => ({
  creditEarnings: jest.fn(async (_userId: string, amount: number, _desc: string, referenceId: string) => {
    mockDb.transactions.push({ amount, referenceId });
  }),
  punchIn: jest.fn(),
}));
jest.mock('./picker.pay', () => ({
  loadPickerPayPolicy: async () => ({}),
  otPayForMinutes: (_policy: unknown, minutes: number) => Math.max(0, minutes),
}));
jest.mock('./picker.rider.models', () => ({}));
jest.mock('../hhd/hhd.models', () => ({}));
jest.mock('../orders/order.model', () => ({}));
jest.mock('../orders/fulfillment.service', () => ({ DEFAULT_HUB_KEY: 'TEST' }));
jest.mock('../../services/sms.service', () => ({}));
jest.mock('./picker.upload.service', () => ({}));
jest.mock('./picker.upload', () => ({}));
jest.mock('./picker.ocr', () => ({}));
jest.mock('./picker.shift.service', () => ({}));
jest.mock('./picker.support.service', () => ({}));
jest.mock('../../utils/publicUserId', () => ({}));
jest.mock('../../realtime/afterPickerShiftChange', () => ({
  afterPickerShiftChange: jest.fn(async () => undefined),
  scheduleAfterPickerShiftChange: jest.fn(),
}));

import { autoCheckoutStaleAttendance, punchOutApp } from './picker.app.service';
import { attendanceBusinessDate, expectedPunchOutAt, shiftDurationMinutes } from './picker.attendance.rules';

const ist = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);

const userId = new mongoose.Types.ObjectId();

function seedSession(shift: Row, punchIn: Date): Row {
  mockDb.shifts.push(shift);
  const row: Row = {
    _id: new mongoose.Types.ObjectId(),
    userId,
    shiftId: String(shift._id),
    punchIn,
    expectedPunchOut: expectedPunchOutAt(punchIn, shiftDurationMinutes(shift)),
    punchOut: null,
    status: 'ON_DUTY',
    breaks: [],
    breakAllowanceMinutes: shift.breakDuration,
    lateByMinutes: 0,
    overtimeMinutes: 0,
    totalWorkedMinutes: 0,
    checkoutType: null,
  };
  mockDb.attendance.push(row);
  return row;
}

const morningShift = () => ({ _id: new mongoose.Types.ObjectId(), startTime: '06:00', endTime: '14:00', breakDuration: 30 });

beforeEach(() => {
  mockDb.attendance = [];
  mockDb.shifts = [];
  mockDb.transactions = [];
  mockDb.closeWrites = 0;
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('manual punch-out', () => {
  it('Test 8: a manual punch-out before the expected punch-out is kept and never overwritten', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    jest.setSystemTime(ist(2026, 10, 2, 12, 0));
    const res = await punchOutApp(String(userId));

    expect(res.punchOut).toEqual(ist(2026, 10, 2, 12, 0));
    expect(res.expectedPunchOut).toEqual(ist(2026, 10, 2, 14, 10));
    expect(res.totalWorkedMinutes).toBe(350);
    expect(res.attendanceStatus).toBe('HALF_DAY'); // 350 / 480 = 72.9%
    expect(res.autoCheckedOut).toBe(false);

    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 14, 12));
    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 3, 9, 0));
    expect(rec.punchOut).toEqual(ist(2026, 10, 2, 12, 0));
    expect(rec.checkoutType).toBe('manual');
    expect(rec.status).toBe('half-day');
    expect(mockDb.closeWrites).toBe(1);
  });

  it('a duplicate punch-out after checkout is rejected without changing the record', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    jest.setSystemTime(ist(2026, 10, 2, 13, 0));
    await punchOutApp(String(userId));
    jest.setSystemTime(ist(2026, 10, 2, 13, 5));
    await expect(punchOutApp(String(userId))).rejects.toThrow('Not punched in');
    expect(rec.punchOut).toEqual(ist(2026, 10, 2, 13, 0));
  });
});

describe('automatic punch-out', () => {
  it('leaves sessions alone before their expected punch-out', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    expect(await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 14, 9))).toBe(0);
    expect(rec.punchOut).toBeNull();
  });

  it('Test 9: punchOut is the expected punch-out, not the time the job ran', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    jest.setSystemTime(ist(2026, 10, 2, 14, 12));
    expect(await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 14, 12))).toBe(1);

    expect(rec.punchOut).toEqual(ist(2026, 10, 2, 14, 10));
    expect(rec.checkoutType).toBe('auto_shift_end');
    expect(rec.totalWorkedMinutes).toBe(480);
    expect(rec.workedPercentage).toBe(100);
    expect(rec.status).toBe('present'); // FULL_DAY
    expect(rec.lateByMinutes).toBe(10); // from the 06:10 punch-in, not the 14:12 run
  });

  it('closes at the expected instant even when the backend was down for hours (app killed / offline / restart)', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 3, 8, 0));
    expect(rec.punchOut).toEqual(ist(2026, 10, 2, 14, 10));
  });

  it('closes an overnight session at punch-in + 10h on the next day', async () => {
    const rec = seedSession({ _id: new mongoose.Types.ObjectId(), startTime: '18:00', endTime: '04:00', breakDuration: 30 }, ist(2026, 10, 2, 18, 25));
    expect(await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 3, 4, 24))).toBe(0);
    expect(await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 3, 4, 30))).toBe(1);
    expect(rec.punchOut).toEqual(ist(2026, 10, 3, 4, 25));
    expect(rec.totalWorkedMinutes).toBe(600);
  });

  it('excludes break overrun from worked time using the existing break rule', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    // 2h break against a 30 min allowance → 90 min overrun.
    rec.breaks = [{ startTime: ist(2026, 10, 2, 9, 0), endTime: ist(2026, 10, 2, 11, 0) }];
    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 14, 15));
    expect(rec.totalWorkedMinutes).toBe(390);
    expect(rec.breakOverrunMinutes).toBe(90);
    expect(rec.status).toBe('present'); // 390 / 480 = 81.25%
  });

  it('Test 10: running the job twice closes once and creates no extra attendance or payroll rows', async () => {
    const rec = seedSession(morningShift(), ist(2026, 10, 2, 6, 10));
    const at = ist(2026, 10, 2, 14, 12);
    const [a, b] = await Promise.all([
      autoCheckoutStaleAttendance(undefined, at),
      autoCheckoutStaleAttendance(undefined, at),
    ]);
    expect(a + b).toBe(1);
    expect(await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 15, 0))).toBe(0);
    expect(mockDb.attendance).toHaveLength(1);
    expect(mockDb.closeWrites).toBe(1);
    expect(rec.punchOut).toEqual(ist(2026, 10, 2, 14, 10));
    expect(mockDb.transactions).toHaveLength(0);
  });

  it('a manual punch-out racing the job credits overtime exactly once', async () => {
    const shift = morningShift();
    seedSession(shift, ist(2026, 10, 2, 6, 10));
    // Manual punch-out at 15:00 (50 min past expected, over the 10 min OT grace).
    jest.setSystemTime(ist(2026, 10, 2, 15, 0));
    await Promise.all([punchOutApp(String(userId)), punchOutApp(String(userId))]);
    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 15, 1));

    expect(mockDb.closeWrites).toBe(1);
    expect(mockDb.transactions).toHaveLength(1);
    expect(mockDb.transactions[0].amount).toBe(50);
  });
});

describe('same-day second shift overtime', () => {
  const day = ist(2026, 10, 2);
  const bookedShift = (startTime: string, endTime: string) =>
    ({ _id: new mongoose.Types.ObjectId(), startTime, endTime, breakDuration: 30, date: day });

  /** Punch-in as `punchIn`/`ensureAttendanceOnStart` do, then a manual punch-out at `out`. */
  async function work(startTime: string, endTime: string, punchIn: Date, out: Date, opts: { legacy?: boolean } = {}) {
    const shift = bookedShift(startTime, endTime);
    const rec = seedSession(shift, punchIn);
    if (!opts.legacy) rec.businessDate = attendanceBusinessDate({ punchIn }, shift);
    jest.setSystemTime(out);
    await punchOutApp(String(userId));
    return rec;
  }

  const otPaid = () => mockDb.transactions.reduce((s, t) => s + t.amount, 0);
  const dayTotals = () => {
    const worked = mockDb.attendance.reduce((s, r) => s + r.totalWorkedMinutes, 0);
    const ot = mockDb.attendance.reduce((s, r) => s + r.overtimeMinutes, 0);
    return { regular: worked - ot, ot, worked };
  };

  it('Test 1: full first shift + second shift → 8h regular, 4h OT', async () => {
    const s1 = await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    const s2 = await work('16:00', '22:00', ist(2026, 10, 2, 16, 0), ist(2026, 10, 2, 20, 0));
    expect(s1.overtimeMinutes).toBe(0);
    expect(s2.overtimeMinutes).toBe(240);
    expect(s2.regularHours).toBe(0);
    expect(s2.businessDate).toBe('2026-10-02');
    expect(dayTotals()).toEqual({ regular: 480, ot: 240, worked: 720 });
    expect(mockDb.attendance).toHaveLength(2);
    expect(otPaid()).toBe(240);
  });

  it('Test 2: a short first shift is topped up to the regular hours before OT starts', async () => {
    const s1 = await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 12, 0));
    const s2 = await work('15:00', '20:00', ist(2026, 10, 2, 15, 0), ist(2026, 10, 2, 20, 0));
    expect(s1.overtimeMinutes).toBe(0);
    expect(s2.overtimeMinutes).toBe(180);
    expect(s2.regularHours).toBe(2);
    expect(dayTotals()).toEqual({ regular: 480, ot: 180, worked: 660 });
    expect(otPaid()).toBe(180);
  });

  it('Test 3: OT inside the first shift is kept and the second shift adds on top', async () => {
    const s1 = await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 30));
    expect(s1.overtimeMinutes).toBe(30);
    expect(dayTotals()).toEqual({ regular: 480, ot: 30, worked: 510 });
    const s2 = await work('16:00', '22:00', ist(2026, 10, 2, 16, 0), ist(2026, 10, 2, 18, 0));
    expect(s2.overtimeMinutes).toBe(120);
    expect(dayTotals()).toEqual({ regular: 480, ot: 150, worked: 630 });
    expect(mockDb.transactions.map((t) => t.amount)).toEqual([30, 120]);
  });

  it('Test 4: no second shift → 8h regular, no OT', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    expect(dayTotals()).toEqual({ regular: 480, ot: 0, worked: 480 });
    expect(mockDb.transactions).toHaveLength(0);
  });

  it('Test 5: a partly worked second shift is all OT, from actual punch-out', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    const s2 = await work('16:00', '00:00', ist(2026, 10, 2, 16, 0), ist(2026, 10, 2, 18, 30));
    expect(s2.overtimeMinutes).toBe(150);
    expect(s2.checkoutType).toBe('manual');
    expect(dayTotals()).toEqual({ regular: 480, ot: 150, worked: 630 });
  });

  it('Test 6: an overnight second shift stays on the booked day', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    const s2 = await work('18:00', '02:00', ist(2026, 10, 2, 18, 0), ist(2026, 10, 2, 22, 0));
    expect(s2.overtimeMinutes).toBe(240);
    expect(s2.businessDate).toBe('2026-10-02');
    expect(dayTotals()).toEqual({ regular: 480, ot: 240, worked: 720 });
  });

  it('an auto punch-out of an OT shift past midnight is OT on the booked day', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    const shift = bookedShift('16:00', '00:00');
    const s2 = seedSession(shift, ist(2026, 10, 2, 16, 10));
    s2.businessDate = attendanceBusinessDate({ punchIn: s2.punchIn }, shift);
    expect(await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 3, 0, 11))).toBe(1);
    expect(s2.punchOut).toEqual(ist(2026, 10, 3, 0, 10));
    expect(s2.checkoutType).toBe('auto_shift_end');
    expect(s2.overtimeMinutes).toBe(480);
    expect(s2.businessDate).toBe('2026-10-02');
  });

  it('Test 7: re-running punch-out and the auto-checkout job never changes OT or pays twice', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    const s2 = await work('16:00', '22:00', ist(2026, 10, 2, 16, 0), ist(2026, 10, 2, 20, 0));
    await expect(punchOutApp(String(userId))).rejects.toThrow('Not punched in');
    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 2, 23, 0));
    await autoCheckoutStaleAttendance(undefined, ist(2026, 10, 3, 9, 0));
    expect(s2.overtimeMinutes).toBe(240);
    expect(mockDb.closeWrites).toBe(2);
    expect(mockDb.transactions).toHaveLength(1);
    expect(otPaid()).toBe(240);
  });

  it('counts a legacy first session without a stored business date by its punch-in day', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0), { legacy: true });
    mockDb.attendance[0].businessDate = undefined;
    const s2 = await work('16:00', '22:00', ist(2026, 10, 2, 16, 0), ist(2026, 10, 2, 20, 0));
    expect(s2.overtimeMinutes).toBe(240);
  });

  it('a shift on the next business day starts a fresh regular allowance', async () => {
    await work('06:00', '14:00', ist(2026, 10, 2, 6, 0), ist(2026, 10, 2, 14, 0));
    const shift = { _id: new mongoose.Types.ObjectId(), startTime: '06:00', endTime: '14:00', breakDuration: 30, date: ist(2026, 10, 3) };
    const rec = seedSession(shift, ist(2026, 10, 3, 6, 0));
    rec.businessDate = attendanceBusinessDate({ punchIn: rec.punchIn }, shift);
    jest.setSystemTime(ist(2026, 10, 3, 14, 0));
    await punchOutApp(String(userId));
    expect(rec.overtimeMinutes).toBe(0);
    expect(rec.businessDate).toBe('2026-10-03');
  });
});
