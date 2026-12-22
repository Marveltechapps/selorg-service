import { assertValidPercent, computeProfitShare, roundMoney } from './profit-share.calc';

describe('profit share calculation', () => {
  it('takes the percent of profit (net of GST minus cost) on delivered lines', () => {
    // 2 x ₹118 incl. 18% GST = ₹236, GST ₹36, net ₹200; cost 2 x ₹60 = ₹120; profit ₹80.
    const r = computeProfitShare({
      lines: [{ productId: 'p1', quantity: 2, price: 118, taxAmount: 36 }],
      costByProduct: { p1: 60 },
      percent: 10,
    });
    expect(r.netItemTotal).toBe(200);
    expect(r.profit).toBe(80);
    expect(r.share).toBe(8);
    expect(r.lines[0]).toMatchObject({ eligible: true, reason: 'ok', profit: 80 });
  });

  it('pays nothing on lines without a cost price and reports them', () => {
    const r = computeProfitShare({
      lines: [
        { productId: 'p1', quantity: 1, price: 100 },
        { productId: 'p2', quantity: 1, price: 50 },
      ],
      costByProduct: { p1: 70, p2: 0 },
      percent: 5,
    });
    expect(r.profit).toBe(30);
    expect(r.share).toBe(1.5);
    expect(r.missingCostLines).toBe(1);
    expect(r.lines[1].reason).toBe('missing_cost');
  });

  it('ignores not-delivered lines and lines sold at or below cost', () => {
    const r = computeProfitShare({
      lines: [
        { productId: 'a', quantity: 1, price: 100, itemStatus: 'not_found' },
        { productId: 'b', quantity: 1, price: 100, itemStatus: 'damaged' },
        { productId: 'c', quantity: 1, price: 40 },
        { productId: 'd', quantity: 3, price: 20, itemStatus: 'delivered' },
      ],
      costByProduct: { a: 10, b: 10, c: 45, d: 10 },
      percent: 10,
    });
    expect(r.lines.map((l) => l.reason)).toEqual(['not_delivered', 'not_delivered', 'no_margin', 'ok']);
    expect(r.profit).toBe(30);
    expect(r.share).toBe(3);
  });

  it('reduces the share in proportion to refunds, and to zero on a full refund', () => {
    const base = { lines: [{ productId: 'p', quantity: 1, price: 200 }], costByProduct: { p: 100 }, percent: 10 };
    expect(computeProfitShare(base).share).toBe(10);
    expect(computeProfitShare({ ...base, refundedAmount: 50, orderItemTotal: 200 }).share).toBe(7.5);
    expect(computeProfitShare({ ...base, refundedAmount: 200, orderItemTotal: 200 }).share).toBe(0);
    expect(computeProfitShare({ ...base, refundedAmount: 999, orderItemTotal: 200 }).share).toBe(0);
  });

  it('rounds to paise', () => {
    const r = computeProfitShare({ lines: [{ productId: 'p', quantity: 3, price: 33.33 }], costByProduct: { p: 21.11 }, percent: 7.5 });
    expect(r.profit).toBe(36.66);
    expect(r.share).toBe(2.75);
    expect(roundMoney(1.005)).toBe(1.01);
  });

  it('only accepts a percent from 5 to 10', () => {
    expect(assertValidPercent(5)).toBe(5);
    expect(assertValidPercent('10')).toBe(10);
    expect(assertValidPercent(7.25)).toBe(7.25);
    for (const bad of [4.99, 10.01, 0, -5, NaN, 'abc', null, undefined]) {
      expect(() => assertValidPercent(bad)).toThrow(RangeError);
    }
    expect(() => computeProfitShare({ lines: [], costByProduct: {}, percent: 12 })).toThrow(RangeError);
  });
});
