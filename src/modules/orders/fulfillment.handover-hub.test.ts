/**
 * Handover hub checks must compare canonical warehouse keys (code vs ObjectId alias),
 * not raw string equality — otherwise same-store rack scans fail and auto-assign never runs.
 */
jest.mock('../picker/picker.hub', () => ({
  resolveWarehouseKey: async (raw?: string | null, opts?: { fallbackToDefault?: boolean }) => {
    const v = String(raw || '').trim();
    if (!v) return opts?.fallbackToDefault === false ? null : 'DS-Adyar-01';
    if (v === '507f1f77bcf86cd799439011' || v === 'DS-Adyar-01' || v === 'Adyar') {
      return 'DS-Adyar-01';
    }
    if (v === 'DS-OTHER') return 'DS-OTHER';
    return opts?.fallbackToDefault === false ? null : 'DS-Adyar-01';
  },
}));

const findOneAssign = jest.fn();
jest.mock('../hhd/hhd.models', () => ({
  HHDOrder: {},
  HHDItem: {},
  HHDAssignOrder: { findOne: (...args: unknown[]) => findOneAssign(...args) },
  HHDUser: {},
  HHDInventory: {},
  HHDRack: {},
}));

jest.mock('./order.model', () => ({
  Order: {
    findOne: jest.fn(),
    findById: jest.fn(),
  },
}));

jest.mock('../../services/riderAssignment.notifier', () => ({
  broadcastOfferToHub: jest.fn(),
  listOnlineRiderIds: jest.fn(async () => []),
  notifyRiderAssigned: jest.fn(),
  notifyRiderOrderCancelled: jest.fn(),
  pushOpenOffersToRider: jest.fn(),
}));

jest.mock('../../services/realtime.service', () => ({ emitOpsUpdate: jest.fn() }));
jest.mock('../../services/webpush.service', () => ({ sendWebPush: jest.fn() }));
jest.mock('../../services/fcm.service', () => ({ sendToTokens: jest.fn() }));
jest.mock('../../realtime/orderRealtime', () => ({ orderRealtime: {} }));
jest.mock('../../events/eventBus', () => ({ eventBus: { emit: jest.fn() } }));
jest.mock('../admin-inbox/admin-inbox.service', () => ({ notifyOps: jest.fn() }));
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
jest.mock('../admin/notification-campaign.model', () => ({ NotificationHistory: {} }));

import { Order } from './order.model';
import { assertReadyForHandover, canonicalizeHubKey } from './fulfillment.service';

describe('handover hub canonicalization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findOneAssign.mockReturnValue({ lean: async () => null });
  });

  it('canonicalizeHubKey collapses aliases to DS-Adyar-01', async () => {
    expect(await canonicalizeHubKey('Adyar', { fallbackToDefault: false })).toBe('DS-Adyar-01');
    expect(await canonicalizeHubKey('507f1f77bcf86cd799439011', { fallbackToDefault: false })).toBe(
      'DS-Adyar-01',
    );
  });

  it('allows handover when operator hub and offerHubKey are aliases of the same store', async () => {
    (Order.findOne as jest.Mock).mockResolvedValue({
      _id: 'ord1',
      orderNumber: '1001',
      status: 'getting-packed',
      offerHubKey: 'DS-Adyar-01',
      riderStage: 'offered',
    });

    const order = await assertReadyForHandover('1001', 'Adyar');
    expect(order.orderNumber).toBe('1001');
  });

  it('rejects handover when hubs resolve to different stores', async () => {
    (Order.findOne as jest.Mock).mockResolvedValue({
      _id: 'ord1',
      orderNumber: '1001',
      status: 'getting-packed',
      offerHubKey: 'DS-Adyar-01',
      riderStage: 'offered',
    });

    await expect(assertReadyForHandover('1001', 'DS-OTHER')).rejects.toMatchObject({
      code: 'WRONG_HUB',
    });
  });
});
