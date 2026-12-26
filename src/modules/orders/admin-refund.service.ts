import { AppError } from '../../utils/AppError';
import { CustomerUser } from '../auth/auth.model';
import { Order } from './order.model';
import { orderFilter } from './order.repository';
import { RefundRequest, type IRefundRequest } from './refund-request.model';
import { brandNoEmailAddress, brandText } from '../../config/brand';

export type AdminRefundMethod = 'original_payment' | 'wallet';

export interface AdminRefundInput {
  amount: number;
  method: AdminRefundMethod;
  reasonCode: IRefundRequest['reasonCode'];
  reasonText: string;
  note?: string;
}

const ACTIVE_REFUND_STATUSES = ['pending', 'approved', 'processed', 'escalated', 'completed'];

function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}

/**
 * Queues an ops-initiated refund in the finance refund queue. Money only moves once
 * Finance approves and initiates it, so this never calls a payment gateway.
 */
export async function createAdminOrderRefund(orderIdOrNumber: string, input: AdminRefundInput, actor: string) {
  const order = await Order.findOne(orderFilter(orderIdOrNumber));
  if (!order) throw AppError.notFound('Order');

  const amount = roundMoney(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw AppError.badRequest('Enter a refund amount greater than 0');

  const isCash = order.paymentMethod?.methodType === 'cash';
  const codCollectedByRider = isCash && order.paymentStatus === 'cod_pending' && order.status === 'delivered';
  if (order.paymentStatus !== 'paid' && !codCollectedByRider) {
    throw AppError.conflict(
      isCash ? 'Cash has not been collected for this COD order, so there is nothing to refund' : 'This order has not been paid, so there is nothing to refund',
    );
  }
  if (isCash && input.method === 'original_payment') {
    throw AppError.badRequest(brandText('COD orders cannot be refunded to the original method; refund to the Selorg wallet'));
  }

  const existing = await RefundRequest.find({ orderId: String(order._id), status: { $in: ACTIVE_REFUND_STATUSES } })
    .select('amount')
    .lean();
  const alreadyRefunded = existing.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const refundable = roundMoney(Math.max(0, Number(order.totalBill || 0) - alreadyRefunded));
  if (amount > refundable) {
    throw AppError.badRequest(`Refund exceeds the refundable balance of ₹${refundable}`);
  }

  const customer = (await CustomerUser.findById(order.userId).select('name email phoneNumber').lean()) as
    | { name?: string; email?: string; phoneNumber?: string }
    | null;
  const note = [input.reasonText, input.note].filter(Boolean).join(' — ');

  const refund = await RefundRequest.create({
    orderId: String(order._id),
    orderNumber: order.orderNumber || '',
    customerId: String(order.userId),
    customerName: customer?.name || customer?.email || customer?.phoneNumber || 'Customer',
    customerEmail: customer?.email || brandNoEmailAddress(),
    customerPhone: customer?.phoneNumber || '',
    reasonCode: input.reasonCode,
    reasonText: input.reasonText,
    amount,
    currency: 'INR',
    status: 'pending',
    channel: 'ops_adjustment',
    refundMethod: input.method,
    notes: input.note || '',
    timeline: [{ status: 'pending', timestamp: new Date(), actor, note: note || 'Created from the order workspace' }],
  });

  order.refundId = refund._id as typeof order.refundId;
  order.refundAmount = roundMoney(alreadyRefunded + amount);
  order.refundStatus = 'pending';
  order.timeline.push({
    status: order.status,
    timestamp: new Date(),
    actor,
    note: `Refund of ₹${amount} queued for Finance (ref ${String(refund._id)})`,
  });
  await order.save();

  const { safeNotify } = await import('../admin-inbox/admin-inbox.service');
  const partial = amount < roundMoney(Number(order.totalBill) || amount);
  safeNotify({
    eventType: partial ? 'PAYMENT_PARTIAL_REFUND' : 'REFUND_REQUESTED',
    sourceService: 'admin-refund',
    entityId: String(refund._id),
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    storeId: String(order.storeId || order.offerHubKey || ''),
    customerName: order.customerName,
    amount,
    status: refund.status,
  });

  return {
    refundId: String(refund._id),
    orderNumber: order.orderNumber,
    amount,
    method: input.method,
    status: refund.status,
    refundableAfter: roundMoney(refundable - amount),
  };
}
