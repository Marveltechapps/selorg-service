import {
  approvedRefundAmount,
  customerRefundStatus,
  customerRefundStatusText,
  parseRefundListQuery,
} from './refunds.customer-view';

describe('customer refund contract', () => {
  it('treats a paid refund as completed, not pending', () => {
    expect(customerRefundStatus('completed')).toBe('completed');
    expect(customerRefundStatusText('completed')).toBe('Refund completed');
    expect(approvedRefundAmount('completed', 240)).toBe(240);
  });

  it('keeps processed and approved as completed and escalated as still pending', () => {
    expect(customerRefundStatus('processed')).toBe('completed');
    expect(customerRefundStatus('approved')).toBe('completed');
    expect(customerRefundStatus('escalated')).toBe('pending');
    expect(customerRefundStatusText('escalated')).toBe('Refund under review');
    expect(approvedRefundAmount('escalated', 240)).toBe(0);
    expect(approvedRefundAmount('rejected', 240)).toBe(0);
  });

  it('accepts the app limit query as the page size', () => {
    expect(parseRefundListQuery({ page: '2', limit: '50' })).toEqual({ page: 2, pageSize: 50 });
    expect(parseRefundListQuery({ page: '1', pageSize: '20' })).toEqual({ page: 1, pageSize: 20 });
    expect(parseRefundListQuery({})).toEqual({ page: 1, pageSize: 20 });
  });
});
