import { createHash } from 'crypto';

jest.mock('node-fetch', () => ({ __esModule: true, default: jest.fn() }));

import fetch from 'node-fetch';
import {
  buildWorldlineRefundRequest,
  buildWorldlineStatusRequest,
  inquireWorldlinePayment,
  inquiryGatewayRefs,
  resolveWorldlineInquiry,
  worldlineInquiryDates,
} from './worldline-refund.service';

const fetchMock = fetch as unknown as jest.Mock;

function gatewayReply(body: Record<string, unknown>) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
}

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

describe('buildWorldlineStatusRequest', () => {
  it('sends the documented offline verification body with no amount or token', () => {
    expect(buildWorldlineStatusRequest({ merchantId: 'L1113241', txnId: 'txn-1', dateTime: '25-11-2026' })).toEqual({
      merchant: { identifier: 'L1113241' },
      transaction: {
        deviceIdentifier: 'S',
        currency: 'INR',
        identifier: 'txn-1',
        dateTime: '25-11-2026',
        requestType: 'O',
      },
    });
  });
});

describe('inquireWorldlinePayment', () => {
  const savedMerchant = process.env.WORLDLINE_MERCHANT_ID;

  beforeEach(() => {
    process.env.WORLDLINE_MERCHANT_ID = 'L1113241';
    fetchMock.mockReset();
  });

  afterAll(() => {
    if (savedMerchant === undefined) delete process.env.WORLDLINE_MERCHANT_ID;
    else process.env.WORLDLINE_MERCHANT_ID = savedMerchant;
  });

  it('reads a captured payment and its Worldline references', async () => {
    fetchMock.mockResolvedValue(
      gatewayReply({
        merchantCode: 'L1113241',
        merchantTransactionIdentifier: 'txn-1',
        merchantTransactionRequestType: 'O',
        paymentMethod: {
          paymentTransaction: {
            amount: '54.00',
            bankReferenceIdentifier: '111439937277',
            dateTime: '25-11-2026 18:06:01',
            errorMessage: 'Verification SUCCESS Transaction',
            identifier: '900342152',
            refundIdentifier: 'NA',
            statusCode: '0300',
            statusMessage: 'SUCCESS',
          },
          error: { code: '', desc: '' },
        },
      }),
    );

    const inquiry = await inquireWorldlinePayment({ txnId: 'txn-1', at: new Date('2026-11-25T12:40:00.000Z') });

    expect(inquiry).toEqual({
      statusCode: '0300',
      statusMessage: 'SUCCESS',
      amount: 54,
      tpslTxnId: '900342152',
      bankTxnId: '111439937277',
      tpslTxnTime: '25-11-2026 18:06:01',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      merchant: { identifier: 'L1113241' },
      transaction: {
        deviceIdentifier: 'S',
        currency: 'INR',
        identifier: 'txn-1',
        dateTime: '25-11-2026',
        requestType: 'O',
      },
    });
  });

  it('keeps the bank reason on a decline instead of a bare FAILED', async () => {
    fetchMock.mockResolvedValue(
      gatewayReply({
        merchantTransactionIdentifier: 'txn-1',
        paymentMethod: {
          paymentTransaction: {
            amount: '54.00',
            errorMessage: 'Transaction Fail Declined by Issuer Bank',
            identifier: '900297408',
            statusCode: '0399',
            statusMessage: 'FAILED',
          },
        },
      }),
    );

    const inquiry = await inquireWorldlinePayment({ txnId: 'txn-1' });

    expect(inquiry?.statusCode).toBe('0399');
    expect(inquiry?.statusMessage).toBe('Transaction Fail Declined by Issuer Bank');
  });

  it('ignores a reply about another transaction', async () => {
    fetchMock.mockResolvedValue(
      gatewayReply({
        merchantTransactionIdentifier: 'txn-2',
        paymentMethod: { paymentTransaction: { amount: '54.00', statusCode: '0300', statusMessage: 'SUCCESS' } },
      }),
    );

    await expect(inquireWorldlinePayment({ txnId: 'txn-1' })).resolves.toBeNull();
  });

  it('never reads a not-found reply as a decline', async () => {
    fetchMock.mockResolvedValue(
      gatewayReply({
        merchantTransactionIdentifier: 'txn-1',
        paymentMethod: {
          paymentTransaction: {
            amount: 'NA',
            errorMessage: 'Transactionn Not Found',
            identifier: 'NA',
            statusCode: '9999',
            statusMessage: 'notfound',
          },
        },
      }),
    );

    await expect(resolveWorldlineInquiry({ txnId: 'txn-1' })).resolves.toEqual({ inquiry: null, mapped: 'unknown' });
  });
});

describe('inquiryGatewayRefs', () => {
  it('only carries references Worldline actually returned', () => {
    expect(
      inquiryGatewayRefs({
        statusCode: '0300',
        statusMessage: 'SUCCESS',
        amount: 54,
        tpslTxnId: '900342152',
        bankTxnId: '',
        tpslTxnTime: '25-11-2026 18:06:01',
      }),
    ).toEqual({ tpslTxnId: '900342152', tpslTxnTime: '25-11-2026 18:06:01' });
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
