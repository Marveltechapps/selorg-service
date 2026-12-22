/**
 * Sodakku profit share lifecycle against in-memory stand-ins for the collections
 * (the suite runs without a database, like the rest of this repo's tests).
 */
import { Types } from 'mongoose';

type Row = Record<string, any>;
const db = {
  orders: new Map<string, Row>(),
  refunds: [] as Row[],
  products: new Map<string, Row>(),
  settings: null as Row | null,
  shares: new Map<string, Row>(),
  accounts: new Map<string, Row>(),
};
const clone = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)));
const q = <T>(v: T) => ({ lean: async () => clone(v), then: (res: (x: T) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(v).then(res, rej) });
const sid = (v: unknown) => String(v);

function shareDoc(row: Row) {
  return Object.assign(row, {
    save: async () => {
      db.shares.set(sid(row._id), row);
      return row;
    },
  });
}

jest.mock('../orders/order.model', () => ({
  Order: {
    findById: (id: unknown) => q(db.orders.get(sid(id)) || null),
    findOne: (f: Row) => {
      const o = db.orders.get(sid(f._id));
      return q(o && sid(o.userId) === sid(f.userId) ? o : null);
    },
    find: () => ({ sort: () => ({ limit: () => q([...db.orders.values()].filter((o) => o.status === 'delivered').map((o) => ({ _id: o._id }))) }) }),
  },
}));
jest.mock('../orders/refund-request.model', () => ({
  RefundRequest: {
    find: (f: Row) => q(db.refunds.filter((r) => f.orderId.$in.map(sid).includes(sid(r.orderId)) && f.status.$in.includes(r.status))),
  },
}));
jest.mock('../products/products.model', () => ({
  Product: { find: (f: Row) => q(f._id.$in.map((id: unknown) => db.products.get(sid(id))).filter(Boolean)) },
}));
jest.mock('./profit-share.model', () => ({
  PROFIT_SHARE_SETTINGS_ID: 'default',
  ProfitShareSettings: {
    findById: () => q(db.settings),
    findOneAndUpdate: (_f: Row, u: Row) => {
      db.settings = { _id: 'default', enabled: true, percent: 5, history: [], ...(db.settings || {}), ...(u.$set || {}) };
      return q(db.settings);
    },
  },
  ProfitShare: {
    findOne: (f: Row) => {
      const row = [...db.shares.values()].find((s) => sid(s.orderId) === sid(f.orderId));
      return q(row ? shareDoc(row) : null);
    },
    findById: (id: unknown) => q(db.shares.get(sid(id)) || null),
    create: async (row: Row) => {
      if ([...db.shares.values()].some((s) => sid(s.orderId) === sid(row.orderId))) throw Object.assign(new Error('dup'), { code: 11000 });
      const doc = { _id: new Types.ObjectId(), paidAmount: 0, ...row };
      db.shares.set(sid(doc._id), doc);
      return doc;
    },
    find: () => ({ limit: () => q([]), lean: async () => [] }),
    findOneAndUpdate: (f: Row, pipeline: Row[]) => {
      const row = db.shares.get(sid(f._id));
      if (!row || row.status !== f.status || !(row.shareAmount > 0)) return Promise.resolve(null);
      const s = pipeline[0].$set;
      Object.assign(row, {
        status: s.status,
        paidAmount: row.shareAmount,
        paidAt: s.paidAt,
        paidBy: s.paidBy,
        paymentReference: s.paymentReference,
        payoutDestination: s.payoutDestination,
      });
      row.events.push({ type: 'paid', amount: row.shareAmount });
      return Promise.resolve(row);
    },
  },
  ProfitSharePayoutAccount: {
    findOne: (f: Row) => q(db.accounts.get(sid(f.userId)) || null),
    findOneAndUpdate: (f: Row, u: Row) => {
      const row = { userId: f.userId, ...u.$set, updatedAt: new Date() };
      db.accounts.set(sid(f.userId), row);
      return q(row);
    },
  },
}));

import * as svc from './profit-share.service';

const userId = new Types.ObjectId();
const p1 = new Types.ObjectId();
const p2 = new Types.ObjectId();

function newOrder(extra: Row = {}): Row {
  const o = {
    _id: new Types.ObjectId(),
    orderNumber: `SDK-${db.orders.size + 1}`,
    userId,
    status: 'pending',
    // ₹236 + ₹100 = ₹336 incl. GST
    items: [
      { productId: p1, productName: 'Tomato', quantity: 2, price: 118, taxAmount: 36 },
      { productId: p2, productName: 'Rice', quantity: 1, price: 100, taxAmount: 0 },
    ],
    itemTotal: 336,
    ...extra,
  };
  db.orders.set(sid(o._id), o);
  return o;
}

const shareOf = (o: Row) => [...db.shares.values()].find((s) => sid(s.orderId) === sid(o._id));

beforeEach(() => {
  process.env.APP_BRAND = 'sodakku';
  db.orders.clear();
  db.refunds = [];
  db.shares.clear();
  db.accounts.clear();
  db.settings = null;
  db.products.set(sid(p1), { _id: p1, costPrice: 60, gstRate: 18 });
  db.products.set(sid(p2), { _id: p2, costPrice: 80 });
});
afterAll(() => {
  delete process.env.APP_BRAND;
});

describe('Sodakku profit share lifecycle', () => {
  it('creates nothing before delivery, then earns the configured percent when delivered', async () => {
    await svc.updateSettings({ percent: 10 }, 'admin');
    const o = newOrder();
    expect(await svc.syncOrderProfitShare(o._id)).toBe('skipped');
    o.status = 'delivered';
    // profit: (200 - 120) + (100 - 80) = 100; 10% = 10
    expect(await svc.syncOrderProfitShare(o._id)).toBe('created');
    expect(shareOf(o)).toMatchObject({ status: 'earned', percent: 10, profit: 100, shareAmount: 10 });
    expect(await svc.syncOrderProfitShare(o._id)).toBe('unchanged');
  });

  it('locks the percent at delivery; later settings changes do not rewrite it', async () => {
    await svc.updateSettings({ percent: 10 }, 'admin');
    const o = newOrder({ status: 'delivered' });
    await svc.syncOrderProfitShare(o._id);
    await svc.updateSettings({ percent: 5 }, 'admin');
    expect(await svc.syncOrderProfitShare(o._id)).toBe('unchanged');
    expect(shareOf(o)!.shareAmount).toBe(10);
  });

  it('reverses an earned share when the order is cancelled', async () => {
    const o = newOrder({ status: 'delivered' });
    await svc.syncOrderProfitShare(o._id);
    o.status = 'cancelled';
    expect(await svc.syncOrderProfitShare(o._id)).toBe('reversed');
    expect(shareOf(o)).toMatchObject({ status: 'reversed', shareAmount: 0, reversalReason: 'Order cancelled' });
  });

  it('never creates a share for a cancelled order', async () => {
    const o = newOrder({ status: 'cancelled' });
    expect(await svc.syncOrderProfitShare(o._id)).toBe('skipped');
    expect(shareOf(o)).toBeUndefined();
  });

  it('reduces the share for a partial refund and reverses on a full refund', async () => {
    await svc.updateSettings({ percent: 10 }, 'admin');
    const o = newOrder({ status: 'delivered' });
    await svc.syncOrderProfitShare(o._id);
    db.refunds.push({ orderId: String(o._id), amount: 84, status: 'approved' }); // not counted until processed
    expect(await svc.syncOrderProfitShare(o._id)).toBe('unchanged');
    db.refunds[0].status = 'completed'; // 84 / 336 = 25% refunded
    expect(await svc.syncOrderProfitShare(o._id)).toBe('updated');
    expect(shareOf(o)!.shareAmount).toBe(7.5);
    db.refunds.push({ orderId: o._id, amount: 252, status: 'processed' });
    expect(await svc.syncOrderProfitShare(o._id)).toBe('reversed');
    expect(shareOf(o)!.shareAmount).toBe(0);
  });

  it('marks paid only with a payment reference and a payout account, once', async () => {
    const o = newOrder({ status: 'delivered' });
    await svc.syncOrderProfitShare(o._id);
    const id = sid(shareOf(o)!._id);
    await expect(svc.markSharesPaid([id], '', 'admin')).rejects.toThrow(/reference/i);
    expect((await svc.markSharesPaid([id], 'UTR123', 'admin')).results[0]).toEqual({ id, ok: false, reason: 'no_payout_account' });

    await svc.savePayoutAccount(sid(userId), { method: 'upi', accountHolderName: 'Asha K', upiId: 'asha@okbank' });
    const r = await svc.markSharesPaid([id], 'UTR123', 'admin');
    expect(r.paid).toBe(1);
    expect(shareOf(o)).toMatchObject({ status: 'paid', paidAmount: 5, paymentReference: 'UTR123', paidBy: 'admin' });
    expect(shareOf(o)!.payoutDestination).toMatch(/^UPI as•+@okbank$/);
    expect((await svc.markSharesPaid([id], 'UTR999', 'admin')).results[0].reason).toBe('not_payable');
  });

  it('does not pay a share whose order was cancelled after delivery', async () => {
    const o = newOrder({ status: 'delivered' });
    await svc.syncOrderProfitShare(o._id);
    await svc.savePayoutAccount(sid(userId), { method: 'upi', accountHolderName: 'Asha K', upiId: 'asha@okbank' });
    o.status = 'cancelled';
    const r = await svc.markSharesPaid([sid(shareOf(o)!._id)], 'UTR1', 'admin');
    expect(r.paid).toBe(0);
    expect(shareOf(o)!.status).toBe('reversed');
  });

  it('flags recovery when a paid share is refunded afterwards', async () => {
    await svc.updateSettings({ percent: 10 }, 'admin');
    const o = newOrder({ status: 'delivered' });
    await svc.syncOrderProfitShare(o._id);
    await svc.savePayoutAccount(sid(userId), { method: 'bank', accountHolderName: 'Asha K', accountNumber: '123456789012', ifsc: 'HDFC0001234', bankName: 'HDFC' });
    await svc.markSharesPaid([sid(shareOf(o)!._id)], 'UTR5', 'admin');
    db.refunds.push({ orderId: String(o._id), amount: 336, status: 'completed' });
    expect(await svc.syncOrderProfitShare(o._id)).toBe('recovery_due');
    expect(shareOf(o)).toMatchObject({ status: 'recovery_due', paidAmount: 10, shareAmount: 0 });
    // The customer still sees it as paid.
    expect(svc.toCustomerView(shareOf(o) as never).status).toBe('paid');
  });

  it('stops creating shares while profit sharing is switched off', async () => {
    await svc.updateSettings({ enabled: false }, 'admin');
    const o = newOrder({ status: 'delivered' });
    expect(await svc.syncOrderProfitShare(o._id)).toBe('skipped');
  });

  it('rejects a percent outside 5–10', async () => {
    await expect(svc.updateSettings({ percent: 12 }, 'admin')).rejects.toThrow(/between 5 and 10/);
    await expect(svc.updateSettings({ percent: 4 }, 'admin')).rejects.toThrow(/between 5 and 10/);
  });

  it('validates and masks payout accounts', async () => {
    await expect(svc.savePayoutAccount(sid(userId), { method: 'upi', accountHolderName: 'A K', upiId: 'not-a-upi' })).rejects.toThrow(/UPI/);
    await expect(svc.savePayoutAccount(sid(userId), { method: 'bank', accountHolderName: 'A K', accountNumber: '12', ifsc: 'HDFC0001234' })).rejects.toThrow(/9 to 18/);
    await expect(svc.savePayoutAccount(sid(userId), { method: 'bank', accountHolderName: 'A K', accountNumber: '123456789012', ifsc: 'BAD' })).rejects.toThrow(/IFSC/);
    const v = await svc.savePayoutAccount(sid(userId), { method: 'bank', accountHolderName: 'A K', accountNumber: '1234 5678 9012', ifsc: 'hdfc0001234' });
    expect(v).toMatchObject({ method: 'bank', accountNumber: '••••••••9012', ifsc: 'HDFC0001234', upiId: '' });
  });

  it('estimates the checkout share without storing anything', async () => {
    await svc.updateSettings({ percent: 10 }, 'admin');
    // GST rate comes from the catalogue (18%), not from the client.
    const r = await svc.estimateForItems([{ productId: sid(p1), quantity: 2, price: 118 }]);
    expect(r.share).toBe(8);
    expect(db.shares.size).toBe(0);
  });
});

describe('Selorg is never touched', () => {
  beforeEach(() => {
    process.env.APP_BRAND = 'selorg';
  });

  it('is disabled for the Selorg brand', () => {
    expect(svc.isProfitShareEnabledForBrand()).toBe(false);
  });

  it('skips delivered Selorg orders and writes nothing', async () => {
    const o = newOrder({ status: 'delivered' });
    expect(await svc.syncOrderProfitShare(o._id)).toBe('skipped');
    expect(await svc.syncRecentProfitShares()).toMatchObject({ created: 0, updated: 0, reversed: 0 });
    expect(db.shares.size).toBe(0);
  });

  it('refuses every read and write path', async () => {
    await expect(svc.getSettings()).rejects.toThrow(/not found/i);
    await expect(svc.customerSummary(sid(userId))).rejects.toThrow(/not found/i);
    await expect(svc.markSharesPaid(['x'], 'r', 'a')).rejects.toThrow(/not found/i);
    await expect(svc.savePayoutAccount(sid(userId), { method: 'upi' })).rejects.toThrow(/not found/i);
  });
});
