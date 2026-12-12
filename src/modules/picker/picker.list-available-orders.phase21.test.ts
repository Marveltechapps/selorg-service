/**
 * Phase 21 Fix B + C — diagnostic counts gated; picker preload reuse; offline demotion.
 * Phase 26 A1 — Order.aggregate $facet replaces find+count; A2 DarkStore skip.
 */
const findById = jest.fn();
const orderAggregate = jest.fn();
const orderCount = jest.fn();
const workLocFind = jest.fn();
const darkStoreFind = jest.fn();
const normalizeRiderHubKey = jest.fn();
const getRiderPosition = jest.fn();

jest.mock('../picker/picker.models', () => ({
  PickerUser: { findById: (...args: unknown[]) => findById(...args) },
  PickerWorkLocation: {
    find: (...args: unknown[]) => workLocFind(...args),
  },
  PickerActionLog: {},
  deriveDeliveryMode: (vehicleType: string) =>
    String(vehicleType || '').toLowerCase() === 'auto' ? 'bulk' : 'standard',
}));

jest.mock('../orders/order.model', () => ({
  Order: {
    aggregate: (...args: unknown[]) => orderAggregate(...args),
    countDocuments: (...args: unknown[]) => orderCount(...args),
    find: () => ({
      select: () => ({
        limit: () => ({ lean: async () => [] }),
      }),
    }),
  },
  BULK_EXCEPTION_REASONS: [],
}));

jest.mock('../orders/rider-delivery-cancel.service', () => ({
  expireOverdueAcceptedOrders: jest.fn(async () => 0),
  cancelUndeliveredRiderOrder: jest.fn(),
}));

jest.mock('./picker.rider.models', () => ({
  PickerPodPhoto: {},
  PickerLocationPing: {},
}));

jest.mock('../store/dark-store.model', () => ({
  DarkStore: { find: (...args: unknown[]) => darkStoreFind(...args) },
}));

jest.mock('../store/store.model', () => ({
  Store: {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
    findOne: () => ({ select: () => ({ lean: async () => null }) }),
  },
}));

jest.mock('./picker.hub', () => ({
  normalizeRiderHubKey: (...args: unknown[]) => normalizeRiderHubKey(...args),
  hubKeyAliases: async (key: string) => (key ? [key] : []),
}));

jest.mock('../../services/realtime.service', () => ({
  getRiderPosition: (...args: unknown[]) => getRiderPosition(...args),
  emitOrderStatus: jest.fn(),
  emitToHubRiders: jest.fn(),
}));

jest.mock('../../services/riderAssignment.notifier', () => ({
  notifyRiderAssigned: jest.fn(),
  withdrawOffer: jest.fn(),
}));

jest.mock('../admin-inbox/admin-inbox.service', () => ({
  notifyOps: jest.fn(),
}));

jest.mock('../../services/geocoding.service', () => ({
  geocodeAddress: jest.fn(),
}));

jest.mock('../orders/fulfillment.service', () => ({
  DEFAULT_HUB_KEY: 'DS-Adyar-01',
}));

jest.mock('./picker.cash.service', () => ({
  getCashInHand: jest.fn(),
  recordCodCollection: jest.fn(),
}));

jest.mock('./picker.service', () => ({
  creditEarnings: jest.fn(),
}));

jest.mock('./picker.upload.service', () => ({
  storeProofOfDeliveryPhoto: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { isDebugRiderOffersEnabled, listAvailableOrders } from './picker.order.service';

const PICKER_ID = '6ae854b0050bffec6dbaed7a';

function mockFacet(rows: unknown[], total = rows.length) {
  orderAggregate.mockResolvedValue([{ rows, meta: [{ total }] }]);
}

function chainUser(doc: unknown) {
  const lean = jest.fn().mockResolvedValue(doc);
  const select = jest.fn(() => ({ lean }));
  findById.mockReturnValue({ select });
  return { select, lean };
}

describe('listAvailableOrders Phase 21/26', () => {
  const prevDebug = process.env.DEBUG_RIDER_OFFERS;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.DEBUG_RIDER_OFFERS;
    normalizeRiderHubKey.mockResolvedValue('DS-Adyar-01');
    getRiderPosition.mockResolvedValue(null);
    workLocFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    darkStoreFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    mockFacet([]);
    orderCount.mockResolvedValue(0);
  });

  afterAll(() => {
    if (prevDebug === undefined) delete process.env.DEBUG_RIDER_OFFERS;
    else process.env.DEBUG_RIDER_OFFERS = prevDebug;
  });

  it('Phase 26 A1: uses one aggregate $facet (no separate find/count by default)', async () => {
    expect(isDebugRiderOffersEnabled()).toBe(false);
    chainUser({
      isOnline: true,
      currentLocationId: 'DS-Adyar-01',
      deliveryMode: 'standard',
      vehicleType: 'bike',
    });
    await listAvailableOrders(PICKER_ID, { scope: 'all', page: 1, limit: 20 });
    expect(orderAggregate).toHaveBeenCalledTimes(1);
    expect(orderCount).toHaveBeenCalledTimes(0);
    const pipeline = orderAggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toBeDefined();
    expect(pipeline[1].$facet.rows).toEqual(
      expect.arrayContaining([
        { $sort: { pickerId: -1, isPriority: -1, createdAt: 1 } },
        { $skip: 0 },
        { $limit: 20 },
      ]),
    );
    expect(pipeline[1].$facet.meta).toEqual([{ $count: 'total' }]);
  });

  it('runs diagnostic counts only when DEBUG_RIDER_OFFERS=true', async () => {
    process.env.DEBUG_RIDER_OFFERS = 'true';
    expect(isDebugRiderOffersEnabled()).toBe(true);
    chainUser({
      isOnline: true,
      currentLocationId: 'DS-Adyar-01',
      deliveryMode: 'standard',
      vehicleType: 'bike',
    });
    await listAvailableOrders(PICKER_ID, { scope: 'all', page: 1, limit: 20 });
    expect(orderAggregate).toHaveBeenCalledTimes(1);
    expect(orderCount).toHaveBeenCalledTimes(2);
  });

  it('reuses preloaded picker fields and skips findById', async () => {
    await listAvailableOrders(
      PICKER_ID,
      { scope: 'all', page: 1, limit: 20 },
      {
        isOnline: true,
        currentLocationId: 'DS-Adyar-01',
        deliveryMode: 'standard',
        vehicleType: 'bike',
      },
    );
    expect(findById).not.toHaveBeenCalled();
    expect(normalizeRiderHubKey).toHaveBeenCalledWith(PICKER_ID, 'DS-Adyar-01');
  });

  it('demotes scope=all to mine when offline (preload path)', async () => {
    await listAvailableOrders(
      PICKER_ID,
      { scope: 'all', page: 1, limit: 20 },
      {
        isOnline: false,
        currentLocationId: 'DS-Adyar-01',
        deliveryMode: 'standard',
        vehicleType: 'bike',
      },
    );
    const match = orderAggregate.mock.calls[0][0][0].$match;
    expect(match).toMatchObject({
      pickerId: expect.anything(),
      riderStage: { $in: ['offered', 'accepted', 'at_store', 'picked_up'] },
      status: { $nin: ['delivered', 'cancelled'] },
    });
    expect(match.$or).toEqual(expect.any(Array));
  });

  it('still throws RIDER_OFFLINE for scope=available when offline', async () => {
    await expect(
      listAvailableOrders(
        PICKER_ID,
        { scope: 'available', page: 1, limit: 20 },
        { isOnline: false, currentLocationId: 'DS-Adyar-01', deliveryMode: 'standard' },
      ),
    ).rejects.toMatchObject({ code: 'RIDER_OFFLINE', statusCode: 403 });
  });

  it('loads from DB when preload absent', async () => {
    chainUser({
      isOnline: true,
      currentLocationId: 'DS-Adyar-01',
      deliveryMode: 'standard',
      vehicleType: 'bike',
    });
    await listAvailableOrders(PICKER_ID, { scope: 'mine', page: 1, limit: 10 });
    expect(findById).toHaveBeenCalledWith(PICKER_ID);
  });

  it('Phase 23/26: starts getRiderPosition overlapping order aggregate', async () => {
    const order: string[] = [];
    getRiderPosition.mockImplementation(async () => {
      order.push('pos-start');
      await new Promise((r) => setTimeout(r, 5));
      order.push('pos-end');
      return null;
    });
    orderAggregate.mockImplementation(async () => {
      order.push('agg-end');
      return [{ rows: [], meta: [{ total: 0 }] }];
    });

    await listAvailableOrders(
      PICKER_ID,
      { scope: 'all', page: 1, limit: 20 },
      {
        isOnline: true,
        currentLocationId: 'DS-Adyar-01',
        deliveryMode: 'standard',
        vehicleType: 'bike',
      },
    );
    expect(getRiderPosition).toHaveBeenCalledWith(PICKER_ID);
    expect(order.indexOf('pos-start')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('pos-start')).toBeLessThan(order.indexOf('agg-end'));
  });

  it('Phase 26 A1: totalPages uses facet total independent of page size', async () => {
    mockFacet([], 47);
    const result = await listAvailableOrders(
      PICKER_ID,
      { scope: 'mine', page: 2, limit: 10 },
      { isOnline: true, currentLocationId: 'DS-Adyar-01', deliveryMode: 'standard', vehicleType: 'bike' },
    );
    expect(result.total).toBe(47);
    expect(result.totalPages).toBe(5);
    expect(result.page).toBe(2);
    const pipeline = orderAggregate.mock.calls[0][0];
    expect(pipeline[1].$facet.rows).toEqual(
      expect.arrayContaining([{ $skip: 10 }, { $limit: 10 }]),
    );
  });

  it('Phase 26 A2: skips DarkStore when hubs are fully enriched and no storeIds', async () => {
    const orderId = '6ae854b0050bffec6dbaed7b';
    mockFacet(
      [
        {
          _id: orderId,
          offerHubKey: 'DS-Adyar-01',
          storeId: null,
          pickerId: null,
          riderStage: 'offered',
          status: 'confirmed',
          deliveryType: 'standard',
          items: [],
          deliveryAddress: { line1: 'x', city: 'Chennai', pincode: '600020', latitude: 13.01, longitude: 80.22 },
        },
      ],
      1,
    );
    workLocFind.mockReturnValue({
      select: () => ({
        lean: async () => [
          {
            warehouseKey: 'DS-Adyar-01',
            name: 'Adyar Darkstore',
            address: 'Lattice Bridge Road, Adyar, Chennai',
            coordinates: { latitude: 13.0067, longitude: 80.2206 },
          },
        ],
      }),
    });

    await listAvailableOrders(
      PICKER_ID,
      { scope: 'available', page: 1, limit: 20 },
      { isOnline: true, currentLocationId: 'DS-Adyar-01', deliveryMode: 'standard', vehicleType: 'bike' },
    );
    expect(darkStoreFind).not.toHaveBeenCalled();
  });

  it('Phase 26 A2: still queries DarkStore when hub coords missing', async () => {
    mockFacet(
      [
        {
          _id: '6ae854b0050bffec6dbaed7c',
          offerHubKey: 'DS-Adyar-01',
          storeId: null,
          pickerId: null,
          riderStage: 'offered',
          status: 'confirmed',
          deliveryType: 'standard',
          items: [],
          deliveryAddress: { line1: 'x', city: 'Chennai', pincode: '600020', latitude: 13.01, longitude: 80.22 },
        },
      ],
      1,
    );
    workLocFind.mockReturnValue({
      select: () => ({
        lean: async () => [
          {
            warehouseKey: 'DS-Adyar-01',
            name: 'Adyar Darkstore',
            address: 'Lattice Bridge Road',
            coordinates: null,
          },
        ],
      }),
    });

    await listAvailableOrders(
      PICKER_ID,
      { scope: 'available', page: 1, limit: 20 },
      { isOnline: true, currentLocationId: 'DS-Adyar-01', deliveryMode: 'standard', vehicleType: 'bike' },
    );
    expect(darkStoreFind).toHaveBeenCalled();
  });
});
