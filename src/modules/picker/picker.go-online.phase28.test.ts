/**
 * Phase 28 — goOnline reuses auth preload; mode check avoids populate.
 */
const findById = jest.fn();
const updateOne = jest.fn();
const assignmentFindOne = jest.fn();
const onboardingFindOne = jest.fn();

jest.mock('./picker.models', () => ({
  PickerUser: {
    findById: (...args: unknown[]) => findById(...args),
    updateOne: (...args: unknown[]) => updateOne(...args),
  },
  PickerShiftAssignment: {
    findOne: (...args: unknown[]) => assignmentFindOne(...args),
  },
  PickerActionLog: { create: jest.fn(() => Promise.resolve()) },
  PickerShift: {},
  PickerWorkLocation: {},
  PickerNotification: {},
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: {
    findOne: (...args: unknown[]) => onboardingFindOne(...args),
  },
  PickerBulkBatch: { findOne: jest.fn() },
}));

jest.mock('../orders/order.model', () => ({
  Order: { findOne: jest.fn() },
}));

jest.mock('../../services/realtime.service', () => ({
  emitOpsUpdate: jest.fn(),
  emitToPicker: jest.fn(),
}));

jest.mock('../admin-inbox/admin-inbox.service', () => ({
  safeNotify: jest.fn(),
}));

jest.mock('./picker.cash.service', () => ({
  getCashInHand: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

import { goOnline, hasActiveStartedAssignment } from './picker.shift.service';

const PICKER_ID = '507f1f77bcf86cd799439011';

describe('Phase 28 goOnline auth reuse', () => {
  beforeEach(() => {
    findById.mockReset();
    updateOne.mockReset();
    assignmentFindOne.mockReset();
    onboardingFindOne.mockReset();
  });

  it('skips PickerUser.findById when auth preload matches id+status', async () => {
    assignmentFindOne.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve(null) }),
    });
    const result = await goOnline(
      PICKER_ID,
      undefined,
      {
        _id: PICKER_ID,
        status: 'ACTIVE',
        isOnline: true,
        onlineSince: new Date('2026-11-01T00:00:00.000Z'),
      },
    );
    expect(findById).not.toHaveBeenCalled();
    expect(result.isOnline).toBe(true);
    expect(result.mode).toBe('shiftless');
    expect(result.onlineSince).toBe('2026-11-01T00:00:00.000Z');
  });

  it('loads findById when preload id mismatches', async () => {
    findById.mockReturnValue({
      select: () => ({
        lean: () =>
          Promise.resolve({
            status: 'ACTIVE',
            isOnline: true,
            onlineSince: new Date('2026-11-01T00:00:00.000Z'),
          }),
      }),
    });
    assignmentFindOne.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve({ _id: 'shift1' }) }),
    });
    const result = await goOnline(PICKER_ID, undefined, {
      _id: '507f1f77bcf86cd799439099',
      status: 'ACTIVE',
      isOnline: true,
    });
    expect(findById).toHaveBeenCalled();
    expect(result.mode).toBe('shift');
  });

  it('hasActiveStartedAssignment uses select(_id) without populate', async () => {
    const select = jest.fn(() => ({ lean: () => Promise.resolve({ _id: 'a' }) }));
    const populate = jest.fn();
    assignmentFindOne.mockReturnValue({ select, populate });
    await expect(hasActiveStartedAssignment(PICKER_ID)).resolves.toBe(true);
    expect(select).toHaveBeenCalledWith('_id');
    expect(populate).not.toHaveBeenCalled();
  });
});
