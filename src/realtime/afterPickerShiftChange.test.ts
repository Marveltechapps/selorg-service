/**
 * afterPickerShiftChange must refresh the linked HSD operator exactly once,
 * coalesce concurrent calls, retry once on failure, and skip unlinked pickers.
 */

const refreshHhdHub = jest.fn(async (_userId: string): Promise<void> => undefined);

jest.mock('./orderRealtime', () => ({
  refreshHhdHub: (userId: string) => refreshHhdHub(userId),
}));

const findById = jest.fn(((_id: string) => undefined) as (id: string) => unknown);

jest.mock('../modules/picker/picker.models', () => ({
  PickerUser: {
    findById: (id: string) => findById(id),
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  __resetAfterPickerShiftChangeForTests,
  afterPickerShiftChange,
  scheduleAfterPickerShiftChange,
} from './afterPickerShiftChange';

function leanPicker(hhdUserId: string | null) {
  return {
    select: () => ({
      lean: async () => (hhdUserId ? { hhdUserId } : { hhdUserId: null }),
    }),
  };
}

describe('afterPickerShiftChange', () => {
  beforeEach(() => {
    __resetAfterPickerShiftChangeForTests();
    refreshHhdHub.mockReset();
    refreshHhdHub.mockImplementation(async (_userId: string): Promise<void> => undefined);
    findById.mockReset();
  });

  it('refreshes the linked HSD operator once', async () => {
    findById.mockReturnValue(leanPicker('hhd-operator-1'));
    await afterPickerShiftChange('picker-1');
    expect(findById).toHaveBeenCalledWith('picker-1');
    expect(refreshHhdHub).toHaveBeenCalledTimes(1);
    expect(refreshHhdHub).toHaveBeenCalledWith('hhd-operator-1');
  });

  it('does nothing for an unlinked picker', async () => {
    findById.mockReturnValue(leanPicker(null));
    await afterPickerShiftChange('picker-unlinked');
    expect(refreshHhdHub).not.toHaveBeenCalled();
  });

  it('ignores empty picker ids', async () => {
    await afterPickerShiftChange('');
    expect(findById).not.toHaveBeenCalled();
    expect(refreshHhdHub).not.toHaveBeenCalled();
  });

  it('coalesces concurrent refreshes for the same operator', async () => {
    findById.mockReturnValue(leanPicker('hhd-operator-1'));
    let release!: () => void;
    refreshHhdHub.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const a = afterPickerShiftChange('picker-1');
    const b = afterPickerShiftChange('picker-1');
    // Let both enter before the first refresh resolves.
    await Promise.resolve();
    release();
    await Promise.all([a, b]);
    expect(refreshHhdHub).toHaveBeenCalledTimes(1);
  });

  it('retries once when refreshHhdHub throws', async () => {
    findById.mockReturnValue(leanPicker('hhd-operator-1'));
    refreshHhdHub
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(undefined);
    await afterPickerShiftChange('picker-1');
    expect(refreshHhdHub).toHaveBeenCalledTimes(2);
  });

  it('scheduleAfterPickerShiftChange still refreshes without awaiting', async () => {
    findById.mockReturnValue(leanPicker('hhd-operator-1'));
    scheduleAfterPickerShiftChange('picker-1');
    await new Promise((r) => setImmediate(r));
    expect(refreshHhdHub).toHaveBeenCalledTimes(1);
  });
});
