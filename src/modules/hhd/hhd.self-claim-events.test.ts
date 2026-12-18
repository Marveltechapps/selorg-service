/**
 * REG-03 / NEW-01: real claimHhdOrder path must emit assignment:assigned without inbox row.
 * Fails if claim calls notifyHhdOrderAssignment (which creates HHDNotification).
 */
const emits: Array<{ userId: string; event: string; body: Record<string, unknown> }> = [];
const notificationCreates: unknown[] = [];

const userId = '507f1f77bcf86cd799439011';
const orderId = 'ORD-CLAIM-REG03';

jest.mock('../../realtime/orderRealtime', () => ({
  orderRealtime: {
    notifyHhdUser: (uid: string, event: string, body: Record<string, unknown>) => {
      emits.push({ userId: String(uid), event, body });
    },
  },
}));

const findOneAndUpdate = jest.fn();
const findHhdOrderLean = jest.fn();

jest.mock('./hhd.models', () => ({
  HHDNotification: {
    create: jest.fn(async (doc: unknown) => {
      notificationCreates.push(doc);
      return { _id: 'n1', ...(doc as object) };
    }),
  },
  HHDOrder: {
    findOne: (...a: unknown[]) => findHhdOrderLean(...a),
    findOneAndUpdate: (...a: unknown[]) => findOneAndUpdate(...a),
    findById: jest.fn(),
  },
  HHDUser: {
    findById: jest.fn(() => ({
      select: () => ({ lean: async () => ({ warehouse: 'DS-A', darkstore: 'DS-A' }) }),
    })),
  },
  HHDAssignOrder: {},
  HHDBag: {},
  HHDItem: {},
  HHDPhoto: {},
  HHDScannedItem: {},
}));

jest.mock('../picker/picker.models', () => ({
  PickerUser: {
    findOne: jest.fn(() => ({
      select: () => ({ lean: async () => null }),
    })),
  },
  PickerShiftAssignment: {
    findOne: jest.fn(() => ({
      select: () => ({ lean: async () => null }),
    })),
  },
}));

jest.mock('../orders/order.model', () => ({ Order: {} }));

jest.mock('../orders/fulfillment.service', () => ({
  DEFAULT_HUB_KEY: 'DEFAULT',
  assertCustomerOrderPickable: jest.fn(async () => undefined),
  markCustomerPicking: jest.fn(async () => undefined),
  offerOrderWhenPickerAccepts: jest.fn(async () => undefined),
  openHubRiderOfferOnPickerAssigned: jest.fn(async () => undefined),
}));

jest.mock('./hhd.shift-assign', () => ({
  isHhdUserOnShift: jest.fn(async () => true),
  isHsdBusinessDayTicket: jest.fn(() => true),
  hsdBusinessDayClause: jest.fn(() => ({})),
}));

import { claimHhdOrder } from './hhd.claim';
import { HHDNotification } from './hhd.models';
import * as fulfillment from '../orders/fulfillment.service';

describe('REG-03 claimHhdOrder self-claim events', () => {
  beforeEach(() => {
    emits.length = 0;
    notificationCreates.length = 0;
    (HHDNotification.create as jest.Mock).mockClear();
    jest.mocked(fulfillment.assertCustomerOrderPickable).mockClear();
    jest.mocked(fulfillment.markCustomerPicking).mockClear();
    jest.mocked(fulfillment.offerOrderWhenPickerAccepts).mockClear();
    jest.mocked(fulfillment.openHubRiderOfferOnPickerAssigned).mockClear();

    const existing = {
      orderId,
      userId: null,
      status: 'pending',
      hubKey: 'DS-A',
      assignedAt: null,
      targetTime: 10,
      slaDueAt: null,
      save: jest.fn(),
    };

    // findHhdOrderByRef awaits HHDOrder.findOne(...) as a document (not lean).
    findHhdOrderLean.mockResolvedValue(existing);

    // claim uses findHhdOrderByRef then findOneAndUpdate
    findOneAndUpdate.mockResolvedValue({
      orderId,
      userId,
      status: 'received',
      hubKey: 'DS-A',
    });
  });

  it('claim path creates no HHDNotification and emits one assignment:assigned', async () => {
    const claimed = await claimHhdOrder(userId, orderId);
    expect(claimed.orderId).toBe(orderId);

    expect(notificationCreates).toHaveLength(0);
    expect(HHDNotification.create).not.toHaveBeenCalled();

    expect(emits).toHaveLength(1);
    expect(emits[0]?.userId).toBe(userId);
    expect(emits[0]?.event).toBe('assignment:assigned');
    expect(emits[0]?.body.orderId).toBe(orderId);
    expect(emits[0]?.body.status).toBe('assigned');

    // notifyHhdOrderAssignment would also emit notification:new after create — must stay absent
    expect(emits.some((e) => e.event === 'notification:new')).toBe(false);

    // Picker claim must open the hub rider offer immediately.
    expect(fulfillment.openHubRiderOfferOnPickerAssigned).toHaveBeenCalledWith(orderId);
  });
});