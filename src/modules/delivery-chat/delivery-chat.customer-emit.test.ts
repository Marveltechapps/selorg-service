const mockState = {
  notifyCustomer: jest.fn(),
  existing: null as Record<string, unknown> | null,
  order: {
    _id: '507f1f77bcf86cd799439011',
    orderNumber: 'ORD-1',
    userId: '507f191e810c19729de860ea',
    pickerId: 'rider-1',
    riderId: '',
  } as Record<string, unknown> | null,
};

jest.mock('../../services/realtime.service', () => ({
  getIO: () => ({
    to: () => ({
      emit: () => undefined,
    }),
  }),
}));

jest.mock('../../services/admin-realtime', () => ({
  emitAdmin: jest.fn(),
  orderLocationKeys: jest.fn(async () => []),
}));

jest.mock('../../realtime/orderRealtime', () => ({
  orderRealtime: {
    notifyCustomer: (...args: unknown[]) => mockState.notifyCustomer(...args),
  },
}));

jest.mock('../orders/order.model', () => ({
  Order: {
    findOne: () => ({
      select: () => ({
        lean: async () => mockState.order,
      }),
    }),
    exists: async () => true,
  },
}));

jest.mock('./delivery-chat.model', () => ({
  DeliveryMessage: {
    findOne: () => ({
      lean: async () => mockState.existing,
    }),
    create: async (doc: Record<string, unknown>) => ({
      toObject: () => ({ ...doc, createdAt: new Date('2026-11-05T10:00:00.000Z') }),
    }),
  },
}));

import { sendMessage } from './delivery-chat.service';

const orderId = '507f1f77bcf86cd799439011';

describe('rider chat reaches the customer socket once', () => {
  beforeEach(() => {
    mockState.notifyCustomer.mockReset();
    mockState.existing = null;
    mockState.order = {
      _id: orderId,
      orderNumber: 'ORD-1',
      userId: '507f191e810c19729de860ea',
      pickerId: 'rider-1',
      riderId: '',
    };
  });

  it('notifies the customer server exactly once after the message is saved', async () => {
    const result = await sendMessage({
      orderId,
      senderType: 'rider',
      senderId: 'rider-1',
      body: 'At the gate',
    });

    expect(result.duplicate).toBe(false);
    expect(result.message.body).toBe('At the gate');
    expect(mockState.notifyCustomer).toHaveBeenCalledTimes(1);
    expect(mockState.notifyCustomer).toHaveBeenCalledWith(
      '507f191e810c19729de860ea',
      'chat:message',
      expect.objectContaining({
        messageId: expect.stringMatching(/^dm-/),
        body: 'At the gate',
        senderType: 'rider',
        orderId,
        userId: '507f191e810c19729de860ea',
      }),
    );
  });

  it('does not emit again when the client message id was already saved', async () => {
    mockState.existing = {
      messageId: 'dm-existing',
      orderId,
      senderType: 'rider',
      senderId: 'rider-1',
      body: 'At the gate',
      createdAt: new Date('2026-11-05T10:00:00.000Z'),
    };
    const result = await sendMessage({
      orderId,
      senderType: 'rider',
      senderId: 'rider-1',
      body: 'At the gate',
      clientMessageId: 'client-1',
    });
    expect(result.duplicate).toBe(true);
    expect(mockState.notifyCustomer).not.toHaveBeenCalled();
  });

  it('still saves the message when the order has no customer id', async () => {
    mockState.order = { _id: orderId, orderNumber: 'ORD-1', userId: '', pickerId: '', riderId: '' };
    const result = await sendMessage({
      orderId,
      senderType: 'rider',
      senderId: 'rider-1',
      body: 'Hello',
    });
    expect(result.message.body).toBe('Hello');
    expect(mockState.notifyCustomer).not.toHaveBeenCalled();
  });
});
