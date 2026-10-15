type Row = Record<string, any>;

const mockState: { order: Row | null; handover: Row | null; racks: Row[]; orders: Row[]; rackUpdates: Row[] } = {
  order: null,
  handover: null,
  racks: [],
  orders: [],
  rackUpdates: [],
};

function mockQuery<T>(result: () => T) {
  const q: any = {
    select: () => q,
    lean: () => Promise.resolve(result()),
    then: (res: any, rej: any) => Promise.resolve(result()).then(res, rej),
  };
  return q;
}

jest.mock('./order.model', () => ({
  Order: {
    findOne: jest.fn(() => Promise.resolve(mockState.order)),
    findById: jest.fn(() => Promise.resolve(null)),
    find: jest.fn((filter: Row) => mockQuery(() => {
      const statusOr = filter.$or as Row[];
      const stages: string[] = statusOr[0].riderStage.$in;
      const statuses: string[] = statusOr[1].status.$in;
      const ids: string[] = filter.orderNumber?.$in ?? [];
      return mockState.orders.filter(
        (o) => ids.includes(o.orderNumber) && (stages.includes(o.riderStage) || statuses.includes(o.status)),
      );
    })),
  },
}));

jest.mock('../hhd/hhd.models', () => ({
  HHDRack: {
    find: jest.fn(() => mockQuery(() => mockState.racks)),
    updateMany: jest.fn((filter: Row) => {
      mockState.rackUpdates.push(filter);
      return Promise.resolve({});
    }),
  },
  HHDAssignOrder: { findOne: jest.fn(() => mockQuery(() => mockState.handover)) },
  HHDOrder: {},
  HHDItem: {},
  HHDUser: {},
  HHDInventory: {},
}));

jest.mock('../products/products.model', () => ({ Product: {} }));
jest.mock('../products/store-inventory.model', () => ({ StoreInventory: {}, WarehouseInventory: {} }));
jest.mock('../picker/picker.models', () => ({ PickerUser: {}, PickerNotification: {} }));
jest.mock('../picker/picker.rider.models', () => ({ PickerLocationPing: {} }));
jest.mock('../../services/riderAssignment.notifier', () => ({}));
jest.mock('../notifications/notifications.model', () => ({ Notification: {}, PushToken: {} }));
jest.mock('../admin/notification-campaign.model', () => ({ NotificationHistory: {} }));
jest.mock('../../services/realtime.service', () => ({}));
jest.mock('../../services/webpush.service', () => ({}));
jest.mock('../../realtime/orderRealtime', () => ({ orderRealtime: {} }));

import { assertReadyForHandover, rackSlotHeldForRider, releaseCollectedDispatchRacks, releaseOtherRackSlots } from './fulfillment.service';

beforeEach(() => {
  mockState.order = null;
  mockState.handover = null;
  mockState.racks = [];
  mockState.orders = [];
  mockState.rackUpdates = [];
});

describe('rack slot lifecycle', () => {
  it('refuses to rack an order that is already out for delivery, before any slot is claimed', async () => {
    mockState.order = { orderNumber: 'ORD-1', status: 'on-the-way', riderStage: null };
    await expect(assertReadyForHandover('ORD-1')).rejects.toMatchObject({ statusCode: 409 });
    expect(mockState.rackUpdates).toHaveLength(0);
  });

  it('allows racking a packed order', async () => {
    mockState.order = { orderNumber: 'ORD-1', status: 'getting-packed', riderStage: 'offered' };
    await expect(assertReadyForHandover('ORD-1')).resolves.toBe(mockState.order);
  });

  it('frees the previous slot when an order is re-racked', async () => {
    await releaseOtherRackSlots('ORD-1', 'rack-new');
    expect(mockState.rackUpdates[0]).toEqual({ currentOrderId: 'ORD-1', _id: { $ne: 'rack-new' } });
  });

  it('does not hold a slot for delivered or cancelled orders', async () => {
    mockState.order = { orderNumber: 'ORD-1', status: 'delivered', riderStage: 'offered' };
    expect(await rackSlotHeldForRider('ORD-1')).toBe(false);
    mockState.order = { orderNumber: 'ORD-1', status: 'getting-packed', riderStage: 'at_store' };
    expect(await rackSlotHeldForRider('ORD-1')).toBe(true);
  });

  it('releases racks for orders that left the store by status, not only by rider stage', async () => {
    mockState.racks = [
      { currentOrderId: 'ORD-DELIVERED', rackCode: 'R1' },
      { currentOrderId: 'ORD-CANCELLED', rackCode: 'R2' },
      { currentOrderId: 'ORD-WAITING', rackCode: 'R3' },
    ];
    mockState.orders = [
      { orderNumber: 'ORD-DELIVERED', status: 'delivered', riderStage: 'offered' },
      { orderNumber: 'ORD-CANCELLED', status: 'cancelled', riderStage: 'cancelled' },
      { orderNumber: 'ORD-WAITING', status: 'getting-packed', riderStage: 'at_store' },
    ];
    await releaseCollectedDispatchRacks();
    const released = mockState.rackUpdates.flatMap((f) => f.currentOrderId?.$in ?? [f.currentOrderId]).filter(Boolean);
    expect(released.sort()).toEqual(['ORD-CANCELLED', 'ORD-DELIVERED']);
  });

  it('leaves a newly scanned bag on a rack an older order already used', async () => {
    mockState.racks = [{ currentOrderId: 'ORD-NEW', rackCode: 'Rack-DS-001-Slot1' }];
    mockState.orders = [
      { orderNumber: 'ORD-OLD', status: 'delivered', riderStage: 'delivered', dispatchBay: 'Rack-DS-001-Slot1' },
    ];
    await releaseCollectedDispatchRacks();
    expect(mockState.rackUpdates).toEqual([]);
  });
});
