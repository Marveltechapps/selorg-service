/**
 * HSD handover must renew open-offer TTL and hub-broadcast (first-accept-wins).
 * Does NOT pre-assign a single rider.
 */
const mockBroadcastOfferToHub = jest.fn(async (..._args: any[]) => ({ riders: 5, pushed: 5 }));
const mockListOnlineRiderIds = jest.fn(async (..._args: any[]) => [
  'rider-a',
  'rider-b',
  'rider-c',
  'rider-d',
  'rider-e',
]);

jest.mock('../../services/riderAssignment.notifier', () => ({
  broadcastOfferToHub: (...args: unknown[]) => mockBroadcastOfferToHub(...args),
  listOnlineRiderIds: (...args: unknown[]) => mockListOnlineRiderIds(...args),
  notifyRiderAssigned: jest.fn(),
  notifyRiderOrderCancelled: jest.fn(),
  pushOpenOffersToRider: jest.fn(),
}));

jest.mock('../picker/picker.hub', () => ({
  resolveWarehouseKey: async (raw?: string | null) => {
    const v = String(raw || '').trim();
    return v || null;
  },
  normalizeRiderHubKey: async (_id: string, raw?: string | null) =>
    String(raw || 'DS-Adyar-01'),
  hubKeyAliases: async (raw?: string | null) => [String(raw || 'DS-Adyar-01')],
  ensureOperationalHubs: async () => undefined,
}));

const orderUpdate = jest.fn(async (..._args: any[]) => ({ _id: 'ord1' }));

jest.mock('./order.model', () => ({
  Order: {
    findByIdAndUpdate: (...args: unknown[]) => orderUpdate(...args),
    findOne: jest.fn(),
    findById: jest.fn(),
  },
}));

jest.mock('../hhd/hhd.models', () => ({
  HHDOrder: {},
  HHDItem: {},
  HHDAssignOrder: {},
  HHDUser: {},
  HHDInventory: {},
  HHDRack: {},
}));
jest.mock('../products/products.model', () => ({ Product: {} }));
jest.mock('../products/store-inventory.model', () => ({
  StoreInventory: {},
  WarehouseInventory: {},
}));
jest.mock('../picker/picker.models', () => ({
  PickerUser: {},
  PickerNotification: { insertMany: jest.fn() },
}));
jest.mock('../picker/picker.rider.models', () => ({ PickerLocationPing: {} }));
jest.mock('../notifications/notifications.model', () => ({
  Notification: {},
  PushToken: {},
}));
jest.mock('../admin/notification-campaign.model', () => ({
  NotificationHistory: {},
}));
jest.mock('../../services/realtime.service', () => ({ emitOpsUpdate: jest.fn() }));
jest.mock('../../services/webpush.service', () => ({ sendWebPush: jest.fn() }));
jest.mock('../../services/fcm.service', () => ({ sendToTokens: jest.fn() }));
jest.mock('../../realtime/orderRealtime', () => ({ orderRealtime: {} }));
jest.mock('../../events/eventBus', () => ({
  eventBus: { emit: jest.fn() },
}));
jest.mock('../admin-inbox/admin-inbox.service', () => ({ notifyOps: jest.fn() }));

import {
  shouldSkipDuplicateRiderOffer,
  tryAutoAssignRiderForOrder,
} from './fulfillment.service';

describe('handover open-offer rebroadcast', () => {
  const now = Date.parse('2026-11-26T12:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    mockListOnlineRiderIds.mockResolvedValue([
      'rider-a',
      'rider-b',
      'rider-c',
      'rider-d',
      'rider-e',
    ]);
    mockBroadcastOfferToHub.mockResolvedValue({ riders: 5, pushed: 5 });
    orderUpdate.mockResolvedValue({ _id: 'ord1' });
  });

  it('skips duplicate broadcast when a live offer already exists (non-force)', async () => {
    const liveUntil = Date.now() + 60_000;
    const order: any = {
      _id: 'ord1',
      orderNumber: '1001',
      pickerId: null,
      riderStage: 'offered',
      offerHubKey: 'DS-Adyar-01',
      offerExpiresAt: new Date(liveUntil),
      deliveryType: 'standard',
      deliveryFee: 40,
      etaMinutes: 20,
      items: [{}, {}],
      deliveryAddress: { line1: 'Street' },
    };

    await tryAutoAssignRiderForOrder(order, { force: false });

    expect(shouldSkipDuplicateRiderOffer(order, Date.now())).toBe(true);
    expect(shouldSkipDuplicateRiderOffer(order, now)).toBe(true);
    expect(mockBroadcastOfferToHub).not.toHaveBeenCalled();
    expect(orderUpdate).not.toHaveBeenCalled();
  });

  it('force=true renews TTL and broadcasts to all hub online riders (handover)', async () => {
    const order: any = {
      _id: 'ord1',
      orderNumber: '1001',
      pickerId: null,
      riderStage: 'offered',
      offerHubKey: 'DS-Adyar-01',
      // Still "live" — handover must force renew + push anyway
      offerExpiresAt: new Date(Date.now() + 30_000),
      deliveryType: 'standard',
      deliveryFee: 40,
      etaMinutes: 20,
      items: [{}, {}, {}],
      deliveryAddress: { line1: 'Adyar Street', city: 'Chennai' },
    };

    await tryAutoAssignRiderForOrder(order, { force: true });

    expect(mockListOnlineRiderIds).toHaveBeenCalledWith('standard', 'DS-Adyar-01');
    expect(orderUpdate).toHaveBeenCalled();
    const setArg = orderUpdate.mock.calls[0][1].$set;
    expect(setArg.riderStage).toBe('offered');
    expect(setArg.pickerId).toBeNull();
    expect(setArg.offerHubKey).toBe('DS-Adyar-01');
    expect(setArg.offerExpiresAt).toBeInstanceOf(Date);
    expect(setArg.offerExpiresAt.getTime()).toBeGreaterThan(Date.now());

    expect(mockBroadcastOfferToHub).toHaveBeenCalledTimes(1);
    const [hub, riders, orderId, payload] = mockBroadcastOfferToHub.mock.calls[0];
    expect(hub).toBe('DS-Adyar-01');
    expect(riders).toEqual(['rider-a', 'rider-b', 'rider-c', 'rider-d', 'rider-e']);
    expect(orderId).toBe('ord1');
    expect(payload.orderNum).toBe('1001');
    // First-accept-wins: no exclusive assignee in the broadcast path
    expect(setArg.pickerId).toBeNull();
  });

  it('does not broadcast when a rider already holds the order', async () => {
    const order: any = {
      _id: 'ord1',
      orderNumber: '1001',
      pickerId: 'rider-c',
      riderStage: 'accepted',
      offerHubKey: 'DS-Adyar-01',
    };

    await tryAutoAssignRiderForOrder(order, { force: true });

    expect(mockBroadcastOfferToHub).not.toHaveBeenCalled();
    expect(orderUpdate).not.toHaveBeenCalled();
  });

  it('marks offer open for the sweeper when no hub riders are online', async () => {
    mockListOnlineRiderIds.mockResolvedValueOnce([]);
    const order: any = {
      _id: 'ord1',
      orderNumber: '1001',
      pickerId: null,
      riderStage: 'offered',
      offerHubKey: 'DS-Adyar-01',
      offerExpiresAt: new Date(Date.now() - 5_000),
      deliveryType: 'standard',
      items: [],
    };

    await tryAutoAssignRiderForOrder(order, { force: true });

    expect(orderUpdate).toHaveBeenCalled();
    expect(mockBroadcastOfferToHub).not.toHaveBeenCalled();
  });
});
