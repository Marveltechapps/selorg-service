import { createHash } from 'crypto';
import { buildWorldlineRefundRequest, worldlineInquiryDates } from './worldline-refund.service';

describe('buildWorldlineRefundRequest', () => {
  it('hashes the Paynimo refund pipe and marks the request as a bank refund', () => {
    const request = buildWorldlineRefundRequest({
      merchantId: 'L1113241',
      txnId: 'txn-1',
      amount: '120.50',
      dateTime: '30-09-2026',
      salt: 'salt',
      deviceId: 'WEBSH2',
    });
    const expected = createHash('sha512')
      .update('L1113241|txn-1|120.50|INR|30-09-2026|R|salt', 'utf8')
      .digest('hex');
    expect(request.token).toBe(expected);
    expect(request.body.transaction.requestType).toBe('R');
    expect(request.body.transaction.identifier).toBe('txn-1');
    expect(request.body.transaction.amount).toBe('120.50');
    expect(request.body.merchant.identifier).toBe('L1113241');
  });
});

describe('worldlineInquiryDates', () => {
  it('asks for the capture day and the previous day when the session is from today', () => {
    const now = new Date('2026-11-14T08:30:00.000Z');
    const dates = worldlineInquiryDates(now, now);
    expect(dates).toHaveLength(2);
    expect(dates[0]).toBe(now);
  });

  it('includes today when the payment row was created on an earlier IST day', () => {
    const now = new Date('2026-11-14T08:30:00.000Z');
    const created = new Date('2026-11-12T08:30:00.000Z');
    const dates = worldlineInquiryDates(created, now);
    expect(dates.length).toBeGreaterThanOrEqual(2);
    expect(dates[0]).toBe(created);
    expect(dates).toContain(now);
  });
});
