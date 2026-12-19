import { brandText } from '../../config/brand';
/** Customer-facing refund status. `approved` means the bank accepted it and has not paid it yet. */

export function customerRefundStatus(status: string): 'completed' | 'processing' | 'rejected' | 'pending' {
  const value = String(status || '').toLowerCase();
  if (value === 'processed' || value === 'completed') return 'completed';
  if (value === 'approved' || value === 'processing') return 'processing';
  if (value === 'rejected') return 'rejected';
  // Escalated refunds are still with support — not paid, not refused.
  if (value === 'escalated') return 'pending';
  return 'pending';
}

export function customerRefundStatusText(status: string): string {
  const value = String(status || '').toLowerCase();
  const map: Record<string, string> = {
    pending: 'Refund pending',
    approved: 'Refund on the way',
    processing: 'Refund on the way',
    processed: 'Refund completed',
    completed: 'Refund completed',
    rejected: 'Refund rejected',
    escalated: 'Refund under review',
  };
  return map[value] || 'Refund pending';
}

/** Gateway refund id, or the UTR Finance records after a verified bank transfer. A captured payment id is not a refund id. */
export function customerTransactionId(refund: {
  providerReference?: string;
  transactionId?: string;
  sourceTxnId?: string;
  refundMethod?: string;
}): string {
  const provider = String(refund.providerReference || '').trim();
  if (provider) return provider;
  const txn = String(refund.transactionId || '').trim();
  const source = String(refund.sourceTxnId || '').trim();
  if (!txn || txn === source) return '';
  if (refund.refundMethod === 'original_payment') return '';
  return txn;
}

export function customerRefundDestination(method?: string): string {
  if (method === 'wallet') return brandText('Selorg Wallet');
  if (method === 'bank_transfer') return 'Bank account';
  return 'Original payment method';
}

/**
 * The customer can submit a bank account only when Worldline cannot refund the
 * original payment and no account is on file yet.
 */
export function customerNeedsBankAccount(refund: {
  status?: string;
  refundMethod?: string;
  providerReference?: string;
  directRefundError?: string;
  bankDetails?: { accountNumber?: string } | null;
}): boolean {
  const status = String(refund.status || '').toLowerCase();
  if (status === 'rejected' || status === 'completed' || status === 'processed') return false;
  if (String(refund.bankDetails?.accountNumber || '').trim()) return false;
  if (String(refund.providerReference || '').trim()) return false;
  if (refund.refundMethod === 'bank_transfer') return true;
  return refund.refundMethod === 'original_payment' && Boolean(String(refund.directRefundError || '').trim());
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
