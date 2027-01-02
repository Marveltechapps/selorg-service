/**
 * Phase 21 Fix A — ensureOperationalHubs once-per-process / TTL + failure recovery.
 */
const updateOne = jest.fn();
const updateMany = jest.fn();

jest.mock('../picker/picker.models', () => ({
  PickerWorkLocation: {
    updateOne: (...args: unknown[]) => updateOne(...args),
    updateMany: (...args: unknown[]) => updateMany(...args),
  },
  PickerUser: { updateOne: jest.fn() },
}));

jest.mock('../store/store.model', () => ({ Store: { findOne: jest.fn() } }));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  __resetOperationalHubsEnsureForTests,
  ensureOperationalHubs,
} from './picker.hub';

describe('ensureOperationalHubs memo', () => {
  const previousBrand = process.env.APP_BRAND;

  beforeEach(() => {
    process.env.APP_BRAND = 'selorg';
    __resetOperationalHubsEnsureForTests();
    updateOne.mockReset();
    updateMany.mockReset();
    updateOne.mockResolvedValue({ acknowledged: true });
    updateMany.mockResolvedValue({ acknowledged: true });
  });

  afterAll(() => {
    if (previousBrand === undefined) delete process.env.APP_BRAND;
    else process.env.APP_BRAND = previousBrand;
  });

  it('runs a single upsert for concurrent callers', async () => {
    let resolveUpdate!: () => void;
    updateOne.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = () => resolve({ acknowledged: true });
        }),
    );

    const a = ensureOperationalHubs();
    const b = ensureOperationalHubs();
    expect(updateOne).toHaveBeenCalledTimes(1);
    resolveUpdate();
    await Promise.all([a, b]);
    expect(updateOne).toHaveBeenCalledTimes(1);
  });

  it('skips upsert on subsequent calls within TTL after success', async () => {
    await ensureOperationalHubs();
    await ensureOperationalHubs();
    await ensureOperationalHubs();
    expect(updateOne).toHaveBeenCalledTimes(1);
  });

  it('retries after a failed ensure', async () => {
    updateOne.mockRejectedValueOnce(new Error('mongo down'));
    await expect(ensureOperationalHubs()).rejects.toThrow('mongo down');
    expect(updateOne).toHaveBeenCalledTimes(1);

    updateOne.mockResolvedValueOnce({ acknowledged: true });
    await expect(ensureOperationalHubs()).resolves.toBeUndefined();
    expect(updateOne).toHaveBeenCalledTimes(2);
  });
});
