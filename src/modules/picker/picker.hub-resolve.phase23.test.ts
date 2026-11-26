/**
 * Phase 23 — resolveWarehouseKey short-circuit + memo (no eligibility change).
 */
const findOne = jest.fn();
const findById = jest.fn();
const storeFindOne = jest.fn();
const darkFindById = jest.fn();
const darkFindOne = jest.fn();

jest.mock('../picker/picker.models', () => ({
  PickerWorkLocation: {
    findOne: (...args: unknown[]) => findOne(...args),
    findById: (...args: unknown[]) => findById(...args),
    updateOne: jest.fn(),
  },
  PickerUser: { updateOne: jest.fn() },
}));

jest.mock('../store/store.model', () => ({
  Store: { findOne: (...args: unknown[]) => storeFindOne(...args) },
}));

jest.mock('../store/dark-store.model', () => ({
  DarkStore: {
    findById: (...args: unknown[]) => darkFindById(...args),
    findOne: (...args: unknown[]) => darkFindOne(...args),
  },
}));

jest.mock('../orders/fulfillment.service', () => ({
  DEFAULT_HUB_KEY: 'DS-Adyar-01',
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  __resetWarehouseKeyMemoForTests,
  resolveWarehouseKey,
} from './picker.hub';

describe('resolveWarehouseKey Phase 23', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetWarehouseKeyMemoForTests();
  });

  it('returns DEFAULT_HUB_KEY without Mongo when already canonical', async () => {
    const key = await resolveWarehouseKey('DS-Adyar-01');
    expect(key).toBe('DS-Adyar-01');
    expect(findOne).not.toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();
    expect(storeFindOne).not.toHaveBeenCalled();
  });

  it('memoizes successful warehouseKey lookups across calls', async () => {
    // Not a Store code/ObjectId — falls through to PickerWorkLocation.
    darkFindOne.mockReturnValue({ select: () => ({ lean: jest.fn().mockResolvedValue(null) }) });
    storeFindOne.mockReturnValue({ select: () => ({ lean: jest.fn().mockResolvedValue(null) }) });
    const lean = jest.fn().mockResolvedValue({ warehouseKey: 'HUB-X' });
    const select = jest.fn(() => ({ lean }));
    findOne.mockReturnValue({ select });

    const a = await resolveWarehouseKey('HUB-X');
    const b = await resolveWarehouseKey('HUB-X');
    expect(a).toBe('HUB-X');
    expect(b).toBe('HUB-X');
    expect(findOne).toHaveBeenCalledTimes(1);
  });

  it('collapses dark_stores ObjectId and code to the same hub key', async () => {
    const storeId = '6ac6363deb79ccf0e5dc2a30';
    darkFindById.mockReturnValue({
      select: () => ({ lean: jest.fn().mockResolvedValue({ _id: storeId, code: 'DS-09', isActive: true }) }),
    });
    darkFindOne.mockReturnValue({
      select: () => ({ lean: jest.fn().mockResolvedValue({ _id: storeId, code: 'DS-09', isActive: true }) }),
    });
    storeFindOne.mockReturnValue({ select: () => ({ lean: jest.fn().mockResolvedValue(null) }) });

    const fromId = await resolveWarehouseKey(storeId, { fallbackToDefault: false });
    __resetWarehouseKeyMemoForTests();
    const fromCode = await resolveWarehouseKey('DS-09', { fallbackToDefault: false });
    expect(fromId).toBe('DS-09');
    expect(fromCode).toBe('DS-09');
    expect(findOne).not.toHaveBeenCalled();
  });
});
