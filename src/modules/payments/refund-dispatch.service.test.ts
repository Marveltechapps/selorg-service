const state: { refund: Record<string, any> | null; saved: number; notified: string[] } = {
  refund: null,
  saved: 0,
  notified: [],
};

function doc(row: Record<string, any>) {
  return {
    ...row,
    timeline: row.timeline || [],
    save: jest.fn(async function save(this: Record<string, unknown>) {
      state.saved += 1;
      state.refund = { ...this };
    }),
    toObject() {
      return this;
    },
  };
}

jest.mock('../orders/refund-request.model', () => ({
  RefundRequest: {
    findById: jest.fn(async () => (state.refund ? doc(state.refund) : null)),
    findOneAndUpdate: jest.fn(async () => (state.refund ? doc(state.refund) : null)),
  },
}));

jest.mock('../orders/order.model', () => ({
  Order: {
    updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
    findById: jest.fn(() => ({ select: () => ({ lean: async () => null }) })),
  },
  // A processed refund loads tip reversal, which imports these enums.
  BULK_EXCEPTION_REASONS: ['unreachable', 'refused', 'address', 'other'],
  RIDER_CANCEL_REASONS: ['unreachable', 'refused', 'address', 'asked', 'vehicle', 'other'],
}));

jest.mock('../auth/auth.model', () => ({
  CustomerUser: { exists: jest.fn(async () => true) },
}));

jest.mock('../notifications/notifications.model', () => ({
  Notification: {
    create: jest.fn(async (row: { title: string }) => {
      state.notified.push(row.title);
      return { _id: 'note-1' };
    }),
  },
}));

jest.mock('../../realtime/orderRealtime', () => ({
  orderRealtime: { publishInboxNotification: jest.fn() },
}));

jest.mock('./worldline-refund.service', () => ({
  refundWorldlinePayment: jest.fn(),
}));

import { dispatchOriginalSourceRefund } from './refund-dispatch.service';
import { refundWorldlinePayment } from './worldline-refund.service';

const refundWorldline = refundWorldlinePayment as jest.Mock;

beforeEach(() => {
  state.refund = null;
  state.saved = 0;
  state.notified = [];
  refundWorldline.mockReset();
});

describe('dispatchOriginalSourceRefund', () => {
  it('stores the Worldline reference when the bank refund is accepted', async () => {
    state.refund = {
      _id: '507f1f77bcf86cd799439011',
      customerId: '507f1f77bcf86cd799439012',
      orderId: '507f1f77bcf86cd799439013',
      orderNumber: 'SEL1',
      amount: 120,
      status: 'pending',
      refundMethod: 'original_payment',
      providerReference: '',
      timeline: [],
    };
    refundWorldline.mockResolvedValue({
      reference: 'WL-REF-1',
      statusCode: '0300',
      outcome: 'completed',
      message: 'Worldline refunded the customer’s bank, UPI, or card',
    });

    const result = await dispatchOriginalSourceRefund('507f1f77bcf86cd799439011', 'system');

    expect(result).toMatchObject({ status: 'completed', orderStatus: 'processed', transactionId: 'WL-REF-1' });
    expect(refundWorldline).toHaveBeenCalledWith({ orderId: '507f1f77bcf86cd799439013', amountInr: 120 });
    expect(state.notified).toContain('Refund processed');
  });

  it('does not mark the refund paid when Worldline rejects it', async () => {
    state.refund = {
      _id: '507f1f77bcf86cd799439011',
      customerId: '507f1f77bcf86cd799439012',
      orderId: '507f1f77bcf86cd799439013',
      orderNumber: 'SEL1',
      amount: 80,
      status: 'pending',
      refundMethod: 'original_payment',
      providerReference: '',
      timeline: [],
    };
    const { AppError } = jest.requireActual('../../utils/AppError') as typeof import('../../utils/AppError');
    refundWorldline.mockRejectedValue(AppError.badRequest('Worldline rejected the refund'));

    const result = await dispatchOriginalSourceRefund('507f1f77bcf86cd799439011', 'system');

    expect(result.status).toBe('pending');
    expect(result.error).toBe('Worldline rejected the refund');
    expect(state.refund?.status).not.toBe('completed');
    expect(state.notified).toContain('Refund needs a bank account');
  });
});
