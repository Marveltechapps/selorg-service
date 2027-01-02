const darkFindOne = jest.fn();
const darkFindById = jest.fn();
const storeFindOne = jest.fn();
const workFindOne = jest.fn();

jest.mock('../picker/picker.models', () => ({
  PickerWorkLocation: {
    findOne: (...args: unknown[]) => workFindOne(...args),
    findById: jest.fn(),
    updateOne: jest.fn(),
    updateMany: jest.fn(),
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
  DEFAULT_HUB_KEY: 'DS-01',
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { __resetWarehouseKeyMemoForTests, resolveWarehouseKey } from './picker.hub';

function leanResult(doc: unknown) {
  return {
    lean: async () => doc,
    select: () => ({ lean: async () => doc }),
  };
}

describe('legacy Adyar hub alias', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetWarehouseKeyMemoForTests();
    storeFindOne.mockReturnValue(leanResult(null));
    workFindOne.mockReturnValue(leanResult({ warehouseKey: 'DS-Adyar-01' }));
    darkFindById.mockReturnValue(leanResult(null));
    darkFindOne.mockImplementation((query: { code?: string }) => {
      if (String(query.code || '').toUpperCase() === 'DS-01') {
        return leanResult({ _id: '6b34cbde32376441892de1ec', code: 'DS-01', isActive: true });
      }
      return leanResult(null);
    });
  });

  it('maps the leftover DS-Adyar-01 key to the Sodakku Adyar store DS-01', async () => {
    await expect(resolveWarehouseKey('DS-Adyar-01', { fallbackToDefault: false })).resolves.toBe('DS-01');
  });
});
