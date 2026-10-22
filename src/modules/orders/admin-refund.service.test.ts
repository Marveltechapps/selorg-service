type Row = Record<string, any>;

const mockState: { order: Row | null; refunds: Row[]; created: Row[]; saves: number } = {
  order: null,
  refunds: [],
  created: [],
  saves: 0,
};

function mockQuery<T>(result: T) {
  const q: any = {
    select: () => q,
    lean: () => Promise.resolve(result),
    then: (res: any, rej: any) => Promise.resolve(result).then(res, rej),
  };
  return q;
}

jest.mock('./order.model', () => {
  const actual = jest.requireActual('./order.model');
  return {
    ...actual,
    Order: {
      findOne: jest.fn(() => {
        if (!mockState.order) return Promise.resolve(null);
        const doc = mockState.order;
        doc.save = async () => { mockState.saves += 1; };
        return Promise.resolve(doc);
      }),
    },
  };
});

jest.mock('./refund-request.model', () => ({
  RefundRequest: {
    find: jest.fn(() => mockQuery(mockState.refunds)),
    create: jest.fn(async (row: Row) => {
      const created = { ...row, _id: 'refund-1' };
      mockState.created.push(created);
      return created;
    }),
  },
}));

jest.mock('../auth/auth.model', () => ({
  CustomerUser: { findById: jest.fn(() => mockQuery({ name: 'Priya Tester', email: 'priya@example.test' })) },
}));

import { createAdminOrderRefund, type AdminRefundInput } from './admin-refund.service';

const baseInput: AdminRefundInput = {
  amount: 100,
  method: 'wallet',
  reasonCode: 'quality_issue',
  reasonText: 'Item refund · Quality issue',
};

function paidOrder(overrides: Row = {}): Row {
  return {
    _id: 'order-1',
    orderNumber: 'ADM-TEST1',
    userId: 'user-1',
    status: 'delivered',
    paymentStatus: 'paid',
    paymentMethod: { methodType: 'upi' },
    totalBill: 299,
    refundAmount: 0,
    refundStatus: 'none',
    timeline: [],
    ...overrides,
  };
}

beforeEach(() => {
  mockState.order = null;
  mockState.refunds = [];
  mockState.created = [];
  mockState.saves = 0;
});

describe('createAdminOrderRefund', () => {
  it('queues a pending ops refund and marks the order', async () => {
    mockState.order = paidOrder();
    const result = await createAdminOrderRefund('ADM-TEST1', baseInput, 'admin · QA');

    expect(result).toMatchObject({ refundId: 'refund-1', amount: 100, status: 'pending', refundableAfter: 199 });
    expect(mockState.created[0]).toMatchObject({
      orderNumber: 'ADM-TEST1',
      channel: 'ops_adjustment',
      status: 'pending',
      refundMethod: 'wallet',
      reasonCode: 'quality_issue',
      customerName: 'Priya Tester',
    });
    expect(mockState.order).toMatchObject({ refundStatus: 'pending', refundAmount: 100, refundId: 'refund-1' });
    expect(mockState.order!.timeline.at(-1).note).toContain('ref refund-1');
    expect(mockState.saves).toBe(1);
  });

  it('refuses a COD order whose cash has not been collected', async () => {
    mockState.order = paidOrder({ paymentStatus: 'pending', paymentMethod: { methodType: 'cash' } });
    await expect(createAdminOrderRefund('ADM-TEST1', baseInput, 'admin')).rejects.toThrow(/Cash has not been collected/);
    expect(mockState.created).toHaveLength(0);
  });

  it('refuses a collected COD refund to the original method', async () => {
    mockState.order = paidOrder({ paymentMethod: { methodType: 'cash' } });
    await expect(
      createAdminOrderRefund('ADM-TEST1', { ...baseInput, method: 'original_payment' }, 'admin'),
    ).rejects.toThrow(/Selorg wallet/);
  });

  it('caps the refund at the balance left after earlier refunds', async () => {
    mockState.order = paidOrder();
    mockState.refunds = [{ amount: 250 }];
    await expect(createAdminOrderRefund('ADM-TEST1', baseInput, 'admin')).rejects.toThrow(/refundable balance of ₹49/);
    expect(mockState.saves).toBe(0);
  });

  it('rejects a zero amount and a missing order', async () => {
    mockState.order = paidOrder();
    await expect(createAdminOrderRefund('ADM-TEST1', { ...baseInput, amount: 0 }, 'admin')).rejects.toThrow(/greater than 0/);
    mockState.order = null;
    await expect(createAdminOrderRefund('NOPE', baseInput, 'admin')).rejects.toThrow(/not found/i);
  });
});
