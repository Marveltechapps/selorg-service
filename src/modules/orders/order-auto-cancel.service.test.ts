const find = jest.fn();
const findById = jest.fn();
const findOneAndUpdate = jest.fn();
const pickerUpdate = jest.fn(async () => ({}));
const onCustomerOrderCancelled = jest.fn(async () => undefined);
const settle = jest.fn(async () => ({ refunded: false, amount: 0 }));
const emitOrderStatus = jest.fn();
const considerTipReversal = jest.fn(async () => undefined);

jest.mock('./order.model', () => ({
  Order: {
    find: (...args: unknown[]) => find(...args),
    findById: (...args: unknown[]) => findById(...args),
    findOneAndUpdate: (...args: unknown[]) => findOneAndUpdate(...args),
  },
}));

jest.mock('../picker/picker.models', () => ({
  PickerUser: { updateOne: pickerUpdate },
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

jest.mock('../rider-earnings/tip.service', () => ({
  considerTipReversal,
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  assertWithinMaxOrderLifetime,
  autoCancelDeadlines,
  isDarkstoreEngaged,
  isOrderEngaged,
  isRiderEngaged,
  maxLifetimeFilter,
  noEngagementFilter,
  runOrderAutoCancelSweep,
} from './order-auto-cancel.service';
import {
  AUTO_CANCEL_MAX_LIFETIME,
  AUTO_CANCEL_NO_ENGAGEMENT,
  CANCELLATION_SOURCE_SYSTEM,
} from './order-auto-cancel.constants';
import { AppError } from '../../utils/AppError';

const ORDER = '6ae854b0050bffec6dbaed7b';
const NOW = new Date('2026-11-26T12:00:00.000Z');

function foundBatch(rows: unknown[]) {
  find.mockReturnValue({
    select: () => ({
      sort: () => ({
        limit: () => ({
          lean: async () => rows,
        }),
      }),
    }),
  });
}

describe('order auto-cancel predicates', () => {
  it('treats rider accept stages as engaged', () => {
    expect(isRiderEngaged({ pickerId: 'x' })).toBe(true);
    expect(isRiderEngaged({ riderStage: 'accepted' })).toBe(true);
    expect(isRiderEngaged({ riderStage: 'offered' })).toBe(false);
    expect(isRiderEngaged({ acceptedAt: NOW })).toBe(true);
  });

  it('treats packing / preparation as darkstore engaged', () => {
    expect(isDarkstoreEngaged({ status: 'confirmed', preparationStage: null })).toBe(false);
    expect(isDarkstoreEngaged({ status: 'getting-packed' })).toBe(true);
    expect(isDarkstoreEngaged({ preparationStage: 'picking' })).toBe(true);
    expect(isDarkstoreEngaged({ preparationStage: 'awaiting_picker' })).toBe(false);
  });

  it('computes deadlines from createdAt without timezone drift', () => {
    const created = new Date('2026-11-26T11:15:00.000Z');
    const d = autoCancelDeadlines(created, NOW.getTime());
    expect(d.noEngagementDeadlineMs - d.createdMs).toBe(30 * 60_000);
    expect(d.maxLifetimeDeadlineMs - d.createdMs).toBe(60 * 60_000);
    // 45 minutes after placement: past 30m, not yet past 60m
    expect(d.pastNoEngagement).toBe(true);
    expect(d.pastMaxLifetime).toBe(false);
    // Exactly 60m is inclusive (deadline reached → cancel)
    const atSixty = autoCancelDeadlines(new Date('2026-11-26T11:00:00.000Z'), NOW.getTime());
    expect(atSixty.pastMaxLifetime).toBe(true);
  });

  it('assertWithinMaxOrderLifetime throws ORDER_EXPIRED past 60m', () => {
    const created = new Date(NOW.getTime() - 61 * 60_000);
    expect(() =>
      assertWithinMaxOrderLifetime({ createdAt: created, status: 'confirmed', orderNumber: 'ORD-1' }, NOW),
    ).toThrow(AppError);
    try {
      assertWithinMaxOrderLifetime({ createdAt: created, status: 'confirmed', orderNumber: 'ORD-1' }, NOW);
    } catch (err) {
      expect((err as AppError).code).toBe('ORDER_EXPIRED');
    }
  });

  it('builds Mongo filters anchored on createdAt cutoffs', () => {
    const thirty = noEngagementFilter(NOW) as { createdAt: { $lte: Date }; status: { $in: string[] } };
    const sixty = maxLifetimeFilter(NOW) as { createdAt: { $lte: Date }; status: { $nin: string[] } };
    expect(NOW.getTime() - thirty.createdAt.$lte.getTime()).toBe(30 * 60_000);
    expect(NOW.getTime() - sixty.createdAt.$lte.getTime()).toBe(60 * 60_000);
    expect(thirty.status.$in).toEqual(['pending', 'confirmed']);
    expect(sixty.status.$nin).toEqual(['delivered', 'cancelled']);
  });

  it('isOrderEngaged is true when either side engaged', () => {
    expect(isOrderEngaged({ status: 'confirmed', riderStage: 'offered' })).toBe(false);
    expect(isOrderEngaged({ status: 'getting-packed', riderStage: 'offered' })).toBe(true);
    expect(isOrderEngaged({ status: 'confirmed', riderStage: 'accepted' })).toBe(true);
  });
});

describe('runOrderAutoCancelSweep', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('cancels max-lifetime orders atomically and settles refunds', async () => {
    foundBatch([{ _id: ORDER }]);
    // Second batch (no-engagement) empty
    find
      .mockReturnValueOnce({
        select: () => ({
          sort: () => ({
            limit: () => ({ lean: async () => [{ _id: ORDER }] }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          sort: () => ({
            limit: () => ({ lean: async () => [] }),
          }),
        }),
      });

    findOneAndUpdate.mockResolvedValue({
      _id: ORDER,
      orderNumber: 'ORD-20261126-00099',
      createdAt: new Date(NOW.getTime() - 70 * 60_000),
      pickerId: '6ae854b0050bffec6dbaed7a',
      riderStage: 'accepted',
      userId: '6ae854b0050bffec6dbaed7c',
    });

    const result = await runOrderAutoCancelSweep(NOW);
    expect(result.maxLifetime).toBe(1);
    expect(result.noEngagement).toBe(0);

    const update = findOneAndUpdate.mock.calls[0][1] as {
      $set: Record<string, unknown>;
      $push: { timeline: { actor: string; note: string } };
    };
    expect(update.$set.status).toBe('cancelled');
    expect(update.$set.cancellationReason).toBe(AUTO_CANCEL_MAX_LIFETIME);
    expect(update.$set.cancellationSource).toBe(CANCELLATION_SOURCE_SYSTEM);
    expect(update.$set.cancelledAt).toEqual(NOW);
    expect(update.$push.timeline.actor).toBe('system');
    expect(settle).toHaveBeenCalledTimes(1);
    expect(onCustomerOrderCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ _id: ORDER }),
      expect.objectContaining({ actor: 'system', riderCause: 'expiry' }),
    );
    expect(pickerUpdate).toHaveBeenCalled();
    expect(emitOrderStatus).toHaveBeenCalledWith(
      ORDER,
      expect.objectContaining({ status: 'cancelled', cancellationReason: AUTO_CANCEL_MAX_LIFETIME }),
    );
  });

  it('skips duplicate cancel when claim loses the race', async () => {
    find
      .mockReturnValueOnce({
        select: () => ({
          sort: () => ({
            limit: () => ({ lean: async () => [{ _id: ORDER }] }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          sort: () => ({
            limit: () => ({ lean: async () => [] }),
          }),
        }),
      });
    findOneAndUpdate.mockResolvedValue(null);
    findById.mockReturnValue({
      select: () => ({ lean: async () => ({ status: 'cancelled', orderNumber: 'ORD-X' }) }),
    });

    const result = await runOrderAutoCancelSweep(NOW);
    expect(result.maxLifetime).toBe(0);
    expect(settle).not.toHaveBeenCalled();
  });

  it('cancels unengaged orders with the 30m reason code', async () => {
    find
      .mockReturnValueOnce({
        select: () => ({
          sort: () => ({
            limit: () => ({ lean: async () => [] }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          sort: () => ({
            limit: () => ({ lean: async () => [{ _id: ORDER }] }),
          }),
        }),
      });

    findOneAndUpdate.mockResolvedValue({
      _id: ORDER,
      orderNumber: 'ORD-20261126-00100',
      createdAt: new Date(NOW.getTime() - 35 * 60_000),
      pickerId: null,
      riderStage: 'offered',
      userId: '6ae854b0050bffec6dbaed7c',
    });

    const result = await runOrderAutoCancelSweep(NOW);
    expect(result.noEngagement).toBe(1);
    const update = findOneAndUpdate.mock.calls[0][1] as { $set: Record<string, unknown> };
    expect(update.$set.cancellationReason).toBe(AUTO_CANCEL_NO_ENGAGEMENT);
  });
});
