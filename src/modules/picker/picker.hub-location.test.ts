/**
 * Rider onboarding lists admin dark stores by Mongo id. Work locations are
 * synced under that same id, while resolveWarehouseKey returns the store code.
 * Hub save must find the listed hub through either alias.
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
  findWorkLocationByHubRef,
} from './picker.hub';

const STORE_ID = '6b34cbde32376441892de1ec';

function leanResult(doc: unknown) {
  return {
    lean: async () => doc,
    select: () => ({ lean: async () => doc }),
  };
}

describe('findWorkLocationByHubRef', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetWarehouseKeyMemoForTests();
    storeFindOne.mockReturnValue(leanResult(null));
    darkFindOne.mockReturnValue(leanResult(null));
    findById.mockReturnValue(leanResult(null));
  });

  it('finds a listed dark-store ObjectId even when warehouseKey was stored as that id', async () => {
    findOne.mockImplementation((query: { warehouseKey?: string }) => {
      if (query.warehouseKey === STORE_ID) {
        return leanResult({ warehouseKey: STORE_ID, name: 'Adyar', isActive: true, type: 'darkstore' });
      }
      return leanResult(null);
    });

    const hub = await findWorkLocationByHubRef(STORE_ID);
    expect(hub).toMatchObject({ warehouseKey: STORE_ID, name: 'Adyar' });
  });

  it('finds the ObjectId work-location row when the rider sends the store code', async () => {
    darkFindById.mockReturnValue(leanResult({ _id: STORE_ID, code: 'DS-01', isActive: true }));
    darkFindOne.mockReturnValue(leanResult({ _id: STORE_ID, code: 'DS-01', isActive: true }));
    findOne.mockImplementation((query: { warehouseKey?: string | { $in: string[] }; $or?: Array<{ warehouseKey?: { $in: string[] } }> }) => {
      if (query.warehouseKey === 'DS-01') return leanResult(null);
      const aliases = query.$or?.flatMap((clause) => clause.warehouseKey?.$in ?? []) ?? [];
      if (aliases.includes(STORE_ID)) {
        return leanResult({ warehouseKey: STORE_ID, name: 'Adyar', isActive: true, type: 'darkstore' });
      }
      return leanResult(null);
    });

    const hub = await findWorkLocationByHubRef('DS-01');
    expect(hub).toMatchObject({ warehouseKey: STORE_ID, name: 'Adyar' });
  });
});
