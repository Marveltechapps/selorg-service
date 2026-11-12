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
  PickerUser: { updateOne: (...args: unknown[]) => pickerUpdate(...args) },
  PickerActionLog: { create: (...args: unknown[]) => actionCreate(...args) },
}));

jest.mock('./fulfillment.service', () => ({
  onCustomerOrderCancelled: (...args: unknown[]) => onCustomerOrderCancelled(...args),
}));

jest.mock('./cancellation.service', () => ({
  settleUndeliveredCancellationRefund: (...args: unknown[]) => settle(...args),
}));

jest.mock('../../services/realtime.service', () => ({
  emitOrderStatus: (...args: unknown[]) => emitOrderStatus(...args),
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

  it('cancels the customer order and does not reassign it or pay the rider', async () => {
    const before = preImage();
    findOneAndUpdate.mockResolvedValue(before);

    const result = await cancelUndeliveredRiderOrder({
      orderId: ORDER,
      source: 'rider',
      riderId: RIDER,
      reason: 'vehicle',
      note: 'puncture',
      now: NOW,
    });

    const update = findOneAndUpdate.mock.calls[0][1] as { $set: Record<string, unknown>; $inc?: unknown };
    expect(update.$set.status).toBe('cancelled');
    expect(update.$set.riderStage).toBe('cancelled');
    expect(update.$set.pickerId).toBeNull();
    expect(update.$set.riderId).toBeNull();
    expect(update.$set.offerExpiresAt).toBeNull();
    expect(update.$set).not.toHaveProperty('riderPayout');
    expect(update.$inc).toBeUndefined();
    expect(String(update.$set.riderStage)).not.toBe('offered');

    expect(settle).toHaveBeenCalledTimes(1);
    expect(onCustomerOrderCancelled).toHaveBeenCalledWith(
      before,
      expect.objectContaining({ riderCause: 'rider', actor: 'rider' }),
    );
    expect(pickerUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ activeOrderId: ORDER }),
      { $set: { activeOrderId: null } },
    );
    expect(emitOrderStatus).toHaveBeenCalledWith(ORDER, expect.objectContaining({ status: 'cancelled', cause: 'rider' }));
    expect(result.cancellation.reassigned).toBe(false);
    expect(result.alreadyCancelled).toBe(false);
    expect(result.status).toBe('cancelled');
  });

  it('treats a duplicate cancel as success and does not refund again', async () => {
    findOneAndUpdate.mockResolvedValueOnce(preImage());
    await cancelUndeliveredRiderOrder({
      orderId: ORDER,
      source: 'rider',
      riderId: RIDER,
      reason: 'vehicle',
      now: NOW,
    });

    findOneAndUpdate.mockResolvedValueOnce(null);
    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: ORDER,
          status: 'cancelled',
          riderStage: 'cancelled',
          pickerId: null,
          cancelledByRiderId: RIDER,
          updatedAt: NOW,
        }),
      }),
    });

    const again = await cancelUndeliveredRiderOrder({
      orderId: ORDER,
      source: 'rider',
      riderId: RIDER,
      reason: 'vehicle',
      now: NOW,
    });

    expect(again.alreadyCancelled).toBe(true);
    expect(again.status).toBe('cancelled');
    expect(settle).toHaveBeenCalledTimes(1);
    expect(onCustomerOrderCancelled).toHaveBeenCalledTimes(1);
  });

  it('refuses a delivered order', async () => {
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

    await expect(
      cancelUndeliveredRiderOrder({ orderId: ORDER, source: 'rider', riderId: RIDER, reason: 'other', note: 'no', now: NOW }),
    ).rejects.toMatchObject({ code: 'CANCELLATION_NOT_ALLOWED' });
    expect(settle).not.toHaveBeenCalled();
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
