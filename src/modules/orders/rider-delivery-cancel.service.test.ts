const find = jest.fn();
const findById = jest.fn();
const findOneAndUpdate = jest.fn();
const pickerUpdate = jest.fn(async () => ({}));
const actionCreate = jest.fn(async () => ({}));
const onCustomerOrderCancelled = jest.fn(async () => undefined);
const settle = jest.fn(async () => ({ refunded: true, amount: 41 }));
const emitOrderStatus = jest.fn();

jest.mock('./order.model', () => ({
  Order: {
    find: (...args: unknown[]) => find(...args),
    findById: (...args: unknown[]) => findById(...args),
    findOneAndUpdate: (...args: unknown[]) => findOneAndUpdate(...args),
  },
}));

jest.mock('../picker/picker.models', () => ({
  PickerUser: { updateOne: pickerUpdate },
  PickerActionLog: { create: actionCreate },
}));

jest.mock('./fulfillment.service', () => ({
  onCustomerOrderCancelled,
}));

jest.mock('./cancellation.service', () => ({
  settleUndeliveredCancellationRefund: settle,
}));

jest.mock('../../services/realtime.service', () => ({
  emitOrderStatus,
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { cancelUndeliveredRiderOrder, expireOverdueAcceptedOrders } from './rider-delivery-cancel.service';

const RIDER = '6ae854b0050bffec6dbaed7a';
const ORDER = '6ae854b0050bffec6dbaed7b';
const NOW = new Date('2026-11-11T12:00:00.000Z');
const WEEK_AGO = new Date('2026-11-06T10:42:00.000Z');

function preImage(overrides: Record<string, unknown> = {}) {
  return {
    _id: ORDER,
    pickerId: RIDER,
    riderStage: 'accepted',
    status: 'getting-packed',
    deliveryType: 'standard',
    orderNumber: 'ORD-20261106-00025',
    userId: '6ae854b0050bffec6dbaed7c',
    acceptedAt: WEEK_AGO,
    ...overrides,
  };
}

function found(rows: unknown[]) {
  find.mockReturnValue({
    select: () => ({
      limit: () => ({ lean: async () => rows }),
    }),
  });
}

describe('cancelUndeliveredRiderOrder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects voluntary rider cancel — customer order must be reoffered, not cancelled', async () => {
    await expect(
      cancelUndeliveredRiderOrder({
        orderId: ORDER,
        source: 'rider',
        riderId: RIDER,
        reason: 'vehicle',
        note: 'puncture',
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'RIDER_CANCEL_MUST_REOFFER' });

    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(onCustomerOrderCancelled).not.toHaveBeenCalled();
  });

  it('cancels the customer order on delivery-window expiry', async () => {
    const before = preImage();
    findOneAndUpdate.mockResolvedValue(before);

    const result = await cancelUndeliveredRiderOrder({
      orderId: ORDER,
      source: 'expiry',
      riderId: RIDER,
      now: NOW,
    });

    const update = findOneAndUpdate.mock.calls[0][1] as { $set: Record<string, unknown> };
    expect(update.$set.status).toBe('cancelled');
    expect(update.$set.riderStage).toBe('cancelled');
    expect(update.$set.pickerId).toBeNull();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(onCustomerOrderCancelled).toHaveBeenCalledWith(
      before,
      expect.objectContaining({ riderCause: 'expiry', actor: 'system' }),
    );
    expect(result.cancellation.reassigned).toBe(false);
    expect(result.status).toBe('cancelled');
  });
});

describe('expireOverdueAcceptedOrders', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('cancels an overdue hold while the rider app is closed', async () => {
    found([{ _id: ORDER, pickerId: RIDER }]);
    findOneAndUpdate.mockResolvedValue(preImage());

    const cancelled = await expireOverdueAcceptedOrders({ now: NOW });

    const filter = find.mock.calls[0][0] as { pickerId?: unknown; status: { $nin: string[] }; deliveryType: { $ne: string } };
    expect(filter.pickerId).toBeUndefined();
    expect(filter.status.$nin).toEqual(expect.arrayContaining(['delivered', 'cancelled']));
    expect(filter.deliveryType.$ne).toBe('bulk');
    expect(cancelled).toBe(1);
    expect(onCustomerOrderCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ pickerId: RIDER }),
      expect.objectContaining({ riderCause: 'expiry', actor: 'system' }),
    );
    const update = findOneAndUpdate.mock.calls[0][1] as { $set: { riderStage: string; status: string } };
    expect(update.$set.status).toBe('cancelled');
    expect(update.$set.riderStage).toBe('cancelled');
  });

  it('does not cancel a delivery that completed before the claim', async () => {
    found([{ _id: ORDER, pickerId: RIDER }]);
    findOneAndUpdate.mockResolvedValue(null);
    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: ORDER,
          status: 'delivered',
          riderStage: 'delivered',
          pickerId: RIDER,
          updatedAt: NOW,
        }),
      }),
    });

    const cancelled = await expireOverdueAcceptedOrders({ now: NOW });
    expect(cancelled).toBe(0);
    expect(settle).not.toHaveBeenCalled();
  });

  it('scopes a list refresh to that rider without touching another rider hold', async () => {
    found([]);
    const cancelled = await expireOverdueAcceptedOrders({ pickerId: RIDER, now: NOW });
    expect(cancelled).toBe(0);
    const filter = find.mock.calls[0][0] as { pickerId: { toString(): string } };
    expect(String(filter.pickerId)).toBe(RIDER);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});
