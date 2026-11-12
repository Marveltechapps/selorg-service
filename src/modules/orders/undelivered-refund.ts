/**
 * Refund split for an order cancelled because the rider did not deliver it.
 * The customer is not charged a cancellation fee: item total, taxes, and the
 * delivery charge sit inside `totalBill` and come back together. Cash on
 * delivery is not refunded to the wallet — nothing was captured. Rider payout
 * and incentives are not part of this plan; they are credited only when a
 * delivery is completed.
 */

export interface UndeliveredRefundOrder {
  paymentStatus?: string | null;
  paymentMethod?: { methodType?: string | null } | null;
  totalBill?: number | null;
  walletDeduction?: number | null;
  walletRefundedAt?: Date | string | null;
  refundStatus?: string | null;
  refundId?: unknown;
}

export type UndeliveredRefundPlan =
  | { action: 'none'; reason: 'already_settled' | 'cod' | 'not_paid' | 'nothing_due' }
  | {
      action: 'refund';
      walletCredit: number;
      externalRefund: number;
      /** Wallet credit reference. External gateway refunds use a separate request. */
      walletReference: 'cancel' | 'cancel-wallet';
    };

function roundMoney(amount: unknown): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

export function undeliveredRefundPlan(order: UndeliveredRefundOrder): UndeliveredRefundPlan {
  if (order.refundStatus === 'processed') return { action: 'none', reason: 'already_settled' };
  if (order.refundStatus === 'pending' && order.refundId) return { action: 'none', reason: 'already_settled' };

  const method = String(order.paymentMethod?.methodType || '').toLowerCase();
  if (method === 'cash' || method === 'cod') return { action: 'none', reason: 'cod' };
  if (order.paymentStatus !== 'paid') return { action: 'none', reason: 'not_paid' };

  const walletDeduction = Math.max(0, roundMoney(order.walletDeduction));
  const walletAlreadyReturned = order.walletRefundedAt ? walletDeduction : 0;
  const gross = Math.max(0, roundMoney(order.totalBill));
  const budget = Math.max(0, roundMoney(gross - walletAlreadyReturned));
  const walletStillHeld = order.walletRefundedAt ? 0 : walletDeduction;
  const walletPortion = Math.min(budget, walletStillHeld);
  const external = Math.max(0, roundMoney(budget - walletPortion));

  if (method === 'wallet') {
    const walletCredit = roundMoney(walletPortion + external);
    if (walletCredit <= 0) return { action: 'none', reason: 'nothing_due' };
    return { action: 'refund', walletCredit, externalRefund: 0, walletReference: 'cancel' };
  }

  const walletCredit = roundMoney(walletPortion);
  const externalRefund = roundMoney(external);
  if (walletCredit <= 0 && externalRefund <= 0) return { action: 'none', reason: 'nothing_due' };
  return {
    action: 'refund',
    walletCredit,
    externalRefund,
    walletReference: walletCredit > 0 ? 'cancel-wallet' : 'cancel',
  };
}
