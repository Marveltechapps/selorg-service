/** Customer-facing refund status. Finance marks paid refunds `completed`. */

export function customerRefundStatus(status: string): 'completed' | 'rejected' | 'pending' {
  const value = String(status || '').toLowerCase();
  if (value === 'processed' || value === 'approved' || value === 'completed') return 'completed';
  if (value === 'rejected') return 'rejected';
  // Escalated refunds are still with support — not paid, not refused.
  if (value === 'escalated') return 'pending';
  return 'pending';
}

export function customerRefundStatusText(status: string): string {
  const value = String(status || '').toLowerCase();
  const map: Record<string, string> = {
    pending: 'Refund pending',
    approved: 'Refund approved',
    processed: 'Refund completed',
    completed: 'Refund completed',
    rejected: 'Refund rejected',
    escalated: 'Refund under review',
  };
  return map[value] || 'Refund pending';
}

/** Rupees already approved or sent. Escalated and pending stay at 0. */
export function approvedRefundAmount(status: string, amount: number): number {
  const value = String(status || '').toLowerCase();
  return ['processed', 'approved', 'completed'].includes(value) ? amount : 0;
}

/** `limit` is what the customer app sends; the web app sends `pageSize`. */
export function parseRefundListQuery(query: { page?: unknown; pageSize?: unknown; limit?: unknown }): {
  page: number;
  pageSize: number;
} {
  const page = Math.max(1, parseInt(String(query.page || ''), 10) || 1);
  const rawSize = query.limit !== undefined && query.limit !== '' ? query.limit : query.pageSize;
  const pageSize = Math.min(100, Math.max(1, parseInt(String(rawSize || ''), 10) || 20));
  return { page, pageSize };
}
