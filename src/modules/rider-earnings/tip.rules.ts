/** Largest tip a customer can add at checkout. Kept in rupees so payouts stay whole. */
export const MAX_DELIVERY_TIP_INR = 500;

export const TIP_REFERENCE_PREFIX = 'tip:';

export function roundInr(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function tipReference(orderId: string): string {
  return `${TIP_REFERENCE_PREFIX}${orderId}`;
}

export function clawbackReference(referenceId: string): string {
  return `clawback:${referenceId}`;
}

export function normalizeDeliveryTip(value: unknown): { ok: true; amount: number } | { ok: false; error: string } {
  if (value == null || value === '') return { ok: true, amount: 0 };
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: 'Delivery tip must be zero or a positive amount' };
  }
  const amount = roundInr(n);
  if (amount > MAX_DELIVERY_TIP_INR) {
    return { ok: false, error: `Delivery tip cannot exceed ₹${MAX_DELIVERY_TIP_INR}` };
  }
  return { ok: true, amount };
}

export interface TipOrderShape {
  _id?: unknown;
  orderNumber?: string;
  status?: string;
  riderStage?: string;
  paymentStatus?: string;
  deliveryTip?: number;
  pickerId?: unknown;
  riderId?: unknown;
  refundStatus?: string;
  refundAmount?: number;
  totalBill?: number;
  tipSettlement?: { status?: string; riderId?: unknown } | null;
  deliveryProof?: { status?: string } | null;
}

export type TipCreditDecision =
  | { action: 'skip'; reason: string; amount: 0 }
  | { action: 'credit'; amount: number; pending: boolean; riderId: string; reason: string };

function riderIdOf(order: TipOrderShape): string {
  const id = String(order.pickerId || order.riderId || '').trim();
  return /^[a-f\d]{24}$/i.test(id) ? id : '';
}

/**
 * A tip is credited only after a real delivery whose payment was captured
 * (prepaid) or collected as cash. Cancelled, failed, and unpaid orders are skipped.
 */
export function tipCreditDecision(order: TipOrderShape, opts?: { pendingReview?: boolean }): TipCreditDecision {
  const amount = roundInr(Number(order.deliveryTip) || 0);
  const settlement = order.tipSettlement?.status;
  if (settlement === 'credited' || settlement === 'pending' || settlement === 'reversed') {
    return { action: 'skip', reason: `already_${settlement}`, amount: 0 };
  }
  if (!(amount > 0)) return { action: 'skip', reason: 'no_tip', amount: 0 };
  if (order.status === 'cancelled' || order.riderStage === 'cancelled') {
    return { action: 'skip', reason: 'cancelled', amount: 0 };
  }
  const delivered = order.status === 'delivered' || order.riderStage === 'delivered';
  if (!delivered) return { action: 'skip', reason: 'not_delivered', amount: 0 };
  if (order.paymentStatus === 'failed' || order.paymentStatus === 'pending') {
    return { action: 'skip', reason: 'payment_not_captured', amount: 0 };
  }
  if (order.paymentStatus !== 'paid' && order.paymentStatus !== 'cod_pending') {
    return { action: 'skip', reason: 'payment_not_captured', amount: 0 };
  }
  if (order.refundStatus === 'processed') return { action: 'skip', reason: 'refunded', amount: 0 };
  if (order.deliveryProof?.status === 'rejected') return { action: 'skip', reason: 'proof_rejected', amount: 0 };
  const riderId = riderIdOf(order);
  if (!riderId) return { action: 'skip', reason: 'no_rider', amount: 0 };
  const pending = opts?.pendingReview === true || order.deliveryProof?.status === 'pending_review';
  return { action: 'credit', amount, pending, riderId, reason: pending ? 'pending_review' : 'delivered' };
}

/** Full refunds, cancellations, failed payments, and rejected proof take the tip back. */
export function shouldReverseTip(order: TipOrderShape): boolean {
  const amount = roundInr(Number(order.deliveryTip) || 0);
  if (!(amount > 0)) return false;
  if (order.tipSettlement?.status === 'reversed') return false;
  if (order.status === 'cancelled' || order.riderStage === 'cancelled') return true;
  if (order.paymentStatus === 'failed') return true;
  if (order.deliveryProof?.status === 'rejected') return true;
  const refunded = roundInr(Number(order.refundAmount) || 0);
  const bill = roundInr(Number(order.totalBill) || 0);
  if (order.refundStatus === 'processed' && bill > 0 && refunded + 0.009 >= bill) return true;
  return false;
}
