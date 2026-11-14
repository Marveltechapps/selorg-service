import {
  approvedRefundAmount,
  customerNeedsBankAccount,
  customerRefundStatus,
  customerRefundStatusText,
  customerTransactionId,
  parseRefundListQuery,
} from './refunds.customer-view';

describe('customer refund contract', () => {
  it('treats a paid refund as completed, not pending', () => {
    expect(customerRefundStatus('completed')).toBe('completed');
    expect(customerRefundStatusText('completed')).toBe('Refund completed');
    expect(approvedRefundAmount('completed', 240)).toBe(240);
  });

  it('keeps a sent refund completed, an accepted bank refund in progress, and an escalated refund pending', () => {
    expect(customerRefundStatus('processed')).toBe('completed');
    expect(customerRefundStatus('approved')).toBe('processing');
    expect(customerRefundStatusText('approved')).toBe('Refund on the way');
    expect(customerRefundStatus('escalated')).toBe('pending');
    expect(customerRefundStatusText('escalated')).toBe('Refund under review');
    expect(approvedRefundAmount('escalated', 240)).toBe(0);
    expect(approvedRefundAmount('rejected', 240)).toBe(0);
  });

  it('shows the Worldline refund id and hides the captured payment id', () => {
    expect(customerTransactionId({ providerReference: 'refund-9', sourceTxnId: 'pay-1', refundMethod: 'original_payment' })).toBe('refund-9');
    expect(customerTransactionId({ transactionId: 'pay-1', sourceTxnId: 'pay-1', refundMethod: 'original_payment' })).toBe('');
    expect(customerTransactionId({ transactionId: 'UTR123', refundMethod: 'bank_transfer' })).toBe('UTR123');
  });

  it('asks for a bank account only after a direct refund fails', () => {
    expect(customerNeedsBankAccount({ status: 'pending', refundMethod: 'original_payment', directRefundError: 'declined' })).toBe(true);
    expect(customerNeedsBankAccount({ status: 'pending', refundMethod: 'original_payment' })).toBe(false);
    expect(customerNeedsBankAccount({ status: 'approved', refundMethod: 'original_payment', providerReference: 'refund-9', directRefundError: 'declined' })).toBe(false);
    expect(customerNeedsBankAccount({ status: 'completed', refundMethod: 'bank_transfer' })).toBe(false);
  });

  it('accepts the app limit query as the page size', () => {
    expect(parseRefundListQuery({ page: '2', limit: '50' })).toEqual({ page: 2, pageSize: 50 });
    expect(parseRefundListQuery({ page: '1', pageSize: '20' })).toEqual({ page: 1, pageSize: 20 });
    expect(parseRefundListQuery({})).toEqual({ page: 1, pageSize: 20 });
  });
});
