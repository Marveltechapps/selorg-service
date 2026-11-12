/**
 * XAPP-01: customer cancel must notify only the assigned rider (socket + push),
 * using the pickerId captured before assignment fields are cleared.
 */
import fs from 'fs';
import path from 'path';

const emitToPicker = jest.fn();
const sendToTokens = jest.fn(async () => 1);

jest.mock('../../services/realtime.service', () => ({
  get emitToPicker() {
    return emitToPicker;
  },
  emitOrderAssigned: jest.fn(),
  emitToHubRiders: jest.fn(),
  emitOrderTaken: jest.fn(),
}));

jest.mock('../../services/fcm.service', () => ({
  get sendToTokens() {
    return sendToTokens;
  },
}));

jest.mock('../picker/picker.rider.models', () => ({
  PickerPushToken: {
    find: jest.fn(() => ({
      select: () => ({
        lean: async () => [{ token: 'tok-a' }],
      }),
    })),
  },
}));

jest.mock('../picker/picker.models', () => ({
  PickerUser: { findById: jest.fn(() => ({ select: () => ({ lean: async () => null }) })) },
}));

jest.mock('../rider/rider.models', () => ({
  Rider: {},
  RiderHR: {},
}));

import { notifyRiderOrderCancelled } from '../../services/riderAssignment.notifier';

describe('XAPP-01 notifyRiderOrderCancelled', () => {
  beforeEach(() => {
    emitToPicker.mockClear();
    sendToTokens.mockClear();
  });

  it('emits order:status cancelled only to rider:{id} and sends push', async () => {
    await notifyRiderOrderCancelled('rider-1', 'order-1', { orderNum: '1042' });
    expect(emitToPicker).toHaveBeenCalledTimes(1);
    expect(emitToPicker).toHaveBeenCalledWith(
      'rider-1',
      'order:status',
      expect.objectContaining({
        orderId: 'order-1',
        riderStage: 'cancelled',
        status: 'cancelled',
      }),
    );
    expect(sendToTokens).toHaveBeenCalledTimes(1);
    const pushCall = sendToTokens.mock.calls[0] as unknown[] | undefined;
    const pushArg = (pushCall?.[1] ?? {}) as {
      data?: Record<string, string>;
      title?: string;
    };
    expect(pushArg.data?.type).toBe('order:cancelled');
    expect(pushArg.data?.orderId).toBe('order-1');
    expect(pushArg.title).toMatch(/cancelled/i);
    expect((pushArg as { body?: string }).body).toMatch(/customer/i);
  });

  it('tells the rider when the 2-hour delivery window expired', async () => {
    await notifyRiderOrderCancelled('rider-1', 'order-1', { orderNum: 'ORD-20261106-00025', cause: 'expiry' });
    const pushArg = (sendToTokens.mock.calls[0] as unknown[] | undefined)?.[1] as { body?: string; data?: Record<string, string> };
    expect(pushArg.body).toMatch(/2 hours/);
    expect(pushArg.data?.cause).toBe('expiry');
    expect(emitToPicker).toHaveBeenCalledWith(
      'rider-1',
      'order:status',
      expect.objectContaining({ cause: 'expiry', status: 'cancelled' }),
    );
  });

  it('no-ops when rider or order id is missing', async () => {
    await notifyRiderOrderCancelled('', 'order-1');
    await notifyRiderOrderCancelled('rider-1', '');
    expect(emitToPicker).not.toHaveBeenCalled();
    expect(sendToTokens).not.toHaveBeenCalled();
  });

  it('does not throw when push tokens are empty', async () => {
    const { PickerPushToken } = jest.requireMock('../picker/picker.rider.models') as {
      PickerPushToken: { find: jest.Mock };
    };
    PickerPushToken.find.mockReturnValueOnce({
      select: () => ({ lean: async () => [] }),
    });
    await expect(notifyRiderOrderCancelled('rider-1', 'order-1')).resolves.toBeUndefined();
    expect(emitToPicker).toHaveBeenCalledTimes(1);
    expect(sendToTokens).not.toHaveBeenCalled();
  });
});

describe('XAPP-01 onCustomerOrderCancelled source contract', () => {
  const src = fs.readFileSync(
    path.join(__dirname, 'fulfillment.service.ts'),
    'utf8',
  );

  it('captures assigned rider before clearing pickerId', () => {
    const fn = src.slice(src.indexOf('export async function onCustomerOrderCancelled'));
    const captureIdx = fn.indexOf('assignedRiderId');
    const clearIdx = fn.indexOf("pickerId: null");
    expect(captureIdx).toBeGreaterThan(-1);
    expect(clearIdx).toBeGreaterThan(captureIdx);
  });

  it('notifies the captured rider and does not add ORDER_CANCELLED to RIDER_EVENTS hub bridge', () => {
    expect(src).toContain('notifyRiderOrderCancelled');
    const realtime = fs.readFileSync(
      path.join(__dirname, '../../services/realtime.service.ts'),
      'utf8',
    );
    const riderEventsBlock = realtime.slice(
      realtime.indexOf('const RIDER_EVENTS'),
      realtime.indexOf('RIDER_EVENTS.forEach'),
    );
    expect(riderEventsBlock).not.toContain('ORDER_CANCELLED');
  });
});
