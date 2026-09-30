import { createHash } from 'crypto';
import { buildWorldlineRefundRequest } from './worldline-refund.service';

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
