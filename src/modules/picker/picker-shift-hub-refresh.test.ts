/**
 * Picker App shift start/end must refresh the linked HSD hub exactly once via
 * the shared afterPickerShiftChange helper (not a second time from availability).
 */

const afterPickerShiftChange = jest.fn();

jest.mock('../../realtime/afterPickerShiftChange', () => ({
  afterPickerShiftChange: (pickerId: string) => afterPickerShiftChange(pickerId),
  scheduleAfterPickerShiftChange: (pickerId: string) => afterPickerShiftChange(pickerId),
}));

jest.mock('../../services/realtime.service', () => ({
  emitOpsUpdate: jest.fn(),
  emitToPicker: jest.fn(),
}));

jest.mock('../admin-inbox/admin-inbox.service', () => ({
  safeNotify: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('./picker.cash.service', () => ({
  getCashInHand: jest.fn(async () => 0),
}));

jest.mock('./picker.config', () => ({
  pickerConfig: { codOfflineCarryLimit: 999999 },
}));

const mongoose = require('mongoose');

const pickerId = new mongoose.Types.ObjectId();
const shiftId = new mongoose.Types.ObjectId();
const assignmentId = new mongoose.Types.ObjectId();
const hhdUserId = new mongoose.Types.ObjectId();

type Row = Record<string, unknown>;

const state: {
  user: Row;
  assignment: Row | null;
  shift: Row;
  startedRows: Row[];
} = {
  user: {
    _id: pickerId,
    status: 'ACTIVE',
    currentLocationId: 'hub-B',
    hhdUserId,
  },
  assignment: null,
  shift: {
    _id: shiftId,
    warehouseKey: 'hub-B',
    startTime: '00:00',
    endTime: '23:59',
    startAt: new Date(Date.now() - 3600000),
    endAt: new Date(Date.now() + 3600000),
    date: new Date(),
  },
  startedRows: [],
};

function leanQuery(result: unknown) {
  const q: any = {
    select: () => q,
    populate: () => q,
    sort: () => q,
    lean: async () => result,
    then: (res: any, rej: any) => Promise.resolve(result).then(res, rej),
  };
  return q;
}

jest.mock('./picker.models', () => ({
  PickerUser: {
    findById: (id: unknown) => {
      if (String(id) !== String(pickerId)) return leanQuery(null);
      return leanQuery(state.user);
    },
    updateOne: jest.fn(async () => ({ matchedCount: 1 })),
  },
  PickerShift: {},
  PickerShiftAssignment: {
    findOne: (q: Row) => {
      if (q.status === 'STARTED' && state.startedRows.length) {
        const row = { ...state.startedRows[0], shiftId: state.shift };
        return leanQuery(row);
      }
      if (q.status === 'ASSIGNED' && state.assignment) {
        const doc: any = {
          ...state.assignment,
          shiftId: state.shift,
        };
        return {
          populate: () => Promise.resolve(doc),
        };
      }
      return {
        populate: () => Promise.resolve(null),
        ...leanQuery(null),
      };
    },
    findOneAndUpdate: async (_filter: Row, update: { $set: Row }, opts?: { new?: boolean }) => {
      if (update.$set?.status === 'STARTED') {
        const started = {
          _id: assignmentId,
          userId: pickerId,
          shiftId,
          status: 'STARTED',
          startedAt: update.$set.startedAt || new Date(),
        };
        state.startedRows = [started];
        state.assignment = null;
        return opts?.new === false ? null : started;
      }
      if (update.$set?.status === 'COMPLETED') {
        state.startedRows = [];
        return {
          _id: assignmentId,
          userId: pickerId,
          shiftId,
          status: 'COMPLETED',
          completedAt: update.$set.completedAt,
        };
      }
      return null;
    },
    find: (q: Row) => {
      if (q.status === 'STARTED') {
        return leanQuery(state.startedRows.map((r) => ({ ...r })));
      }
      return leanQuery([]);
    },
    updateOne: jest.fn(async () => ({ matchedCount: 1 })),
  },
  PickerWorkLocation: {
    findOne: () => leanQuery({ coordinates: null, name: 'Hub B' }),
  },
  PickerActionLog: {},
  PickerNotification: { insertMany: jest.fn(async () => undefined) },
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: { findOne: () => leanQuery(null) },
  PickerBulkBatch: { findOne: () => leanQuery(null) },
}));

jest.mock('../orders/order.model', () => ({
  Order: {
    findOne: () => leanQuery(null),
    aggregate: async () => [],
  },
}));

jest.mock('../hhd/hhd.shift-assign', () => ({
  notifyPickerShiftChanged: jest.fn(async () => undefined),
}));

import { endShift, startShift } from './picker.shift.service';

describe('picker shift hub refresh', () => {
  beforeEach(() => {
    afterPickerShiftChange.mockClear();
    state.assignment = {
      _id: assignmentId,
      userId: pickerId,
      shiftId,
      status: 'ASSIGNED',
    };
    state.startedRows = [];
    state.user.hhdUserId = hhdUserId;
  });

  it('startShift refreshes linked HSD once', async () => {
    const result = await startShift(String(pickerId), String(shiftId), {
      latitude: 13.0,
      longitude: 80.2,
    });
    expect(result.status).toBe('started');
    // Dynamic import settles on the next microtask.
    await new Promise((r) => setImmediate(r));
    expect(afterPickerShiftChange).toHaveBeenCalledTimes(1);
    expect(afterPickerShiftChange).toHaveBeenCalledWith(String(pickerId));
  });

  it('already-STARTED idempotent start still refreshes a missing/stale hub', async () => {
    state.assignment = null;
    state.startedRows = [
      {
        _id: assignmentId,
        userId: pickerId,
        shiftId,
        status: 'STARTED',
        startedAt: new Date(Date.now() - 60000),
      },
    ];
    const { PickerShiftAssignment } = require('./picker.models');
    const originalFindOne = PickerShiftAssignment.findOne;
    PickerShiftAssignment.findOne = (q: Row) => {
      if (q.status === 'STARTED' && state.startedRows.length) {
        const row = {
          ...state.startedRows[0],
          shiftId: state.shift,
        };
        return {
          populate: () => Promise.resolve(row),
        };
      }
      return originalFindOne(q);
    };

    const result = await startShift(String(pickerId), String(shiftId), {
      latitude: 13.0,
      longitude: 80.2,
    });
    expect(result.status).toBe('started');
    await new Promise((r) => setImmediate(r));
    expect(afterPickerShiftChange).toHaveBeenCalledTimes(1);
    expect(afterPickerShiftChange).toHaveBeenCalledWith(String(pickerId));
  });

  it('endShift refreshes linked HSD once (hub clear path)', async () => {
    state.assignment = null;
    state.startedRows = [
      {
        _id: assignmentId,
        userId: pickerId,
        shiftId,
        status: 'STARTED',
        startedAt: new Date(Date.now() - 60000),
      },
    ];
    // endShift uses findOne without populate for STARTED
    const { PickerShiftAssignment } = require('./picker.models');
    PickerShiftAssignment.findOne = (q: Row) => {
      if (q.status === 'STARTED' && state.startedRows.length) {
        return Promise.resolve({
          _id: assignmentId,
          userId: pickerId,
          shiftId,
          status: 'STARTED',
          startedAt: state.startedRows[0].startedAt,
        });
      }
      return Promise.resolve(null);
    };

    const result = await endShift(String(pickerId), String(shiftId));
    expect(result.status).toBe('completed');
    await new Promise((r) => setImmediate(r));
    expect(afterPickerShiftChange).toHaveBeenCalledTimes(1);
    expect(afterPickerShiftChange).toHaveBeenCalledWith(String(pickerId));
  });

  it('availability controller source no longer double-refreshes', () => {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../hhd/hhd.availability.controller.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/refreshHhdHub/);
  });
});
