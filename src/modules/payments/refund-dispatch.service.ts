import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { CustomerUser } from '../auth/auth.model';
import { Notification } from '../notifications/notifications.model';
import { CATEGORIES } from '../notifications/notifications.constants';
import { Order } from '../orders/order.model';
import { RefundRequest, type IRefundRequest } from '../orders/refund-request.model';
import { orderRealtime } from '../../realtime/orderRealtime';
import { refundWorldlinePayment } from './worldline-refund.service';

const CLAIM_STALE_MS = 2 * 60 * 1000;

export interface BankAccountInput {
  accountHolder: string;
  accountNumber: string;
  ifsc: string;
  bankName: string;
}

export interface DispatchResult {
  status: 'pending' | 'approved' | 'completed';
  orderStatus: 'pending' | 'approved' | 'processed';
  error?: string;
  transactionId?: string;
}

const IFSC = /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/;

export function parseBankAccount(input: BankAccountInput): BankAccountInput {
  const accountHolder = String(input?.accountHolder || '').trim();
  const accountNumber = String(input?.accountNumber || '').trim();
  const ifsc = String(input?.ifsc || '').trim().toUpperCase();
  const bankName = String(input?.bankName || '').trim();
  if (accountHolder.length < 2 || accountHolder.length > 80) {
    throw AppError.badRequest('Enter the account holder name');
  }
  if (!/^\d{9,18}$/.test(accountNumber)) {
    throw AppError.badRequest('Enter a valid account number');
  }
  if (!IFSC.test(ifsc)) {
    throw AppError.badRequest('Enter a valid IFSC');
  }
  if (bankName.length < 2 || bankName.length > 80) {
    throw AppError.badRequest('Enter the bank name');
  }
  return { accountHolder, accountNumber, ifsc, bankName };
}

function orderStatusFor(status: string): DispatchResult['orderStatus'] {
  if (status === 'completed' || status === 'processed') return 'processed';
  if (status === 'approved') return 'approved';
  return 'pending';
}

function resultFrom(refund: { status?: string; providerReference?: string; transactionId?: string }, error?: string): DispatchResult {
  const status = refund.status === 'completed' || refund.status === 'processed'
    ? 'completed'
    : refund.status === 'approved'
      ? 'approved'
      : 'pending';
  return {
    status,
    orderStatus: orderStatusFor(String(refund.status || '')),
    transactionId: String(refund.providerReference || refund.transactionId || '').trim() || undefined,
    ...(error ? { error } : {}),
  };
}

async function syncOrder(refund: { orderId?: unknown; orderNumber?: string }, refundStatus: DispatchResult['orderStatus']) {
  const match: Record<string, unknown>[] = [];
  if (refund.orderId && mongoose.Types.ObjectId.isValid(String(refund.orderId))) match.push({ _id: refund.orderId });
  if (refund.orderNumber) match.push({ orderNumber: refund.orderNumber });
  if (match.length === 0) return;
  await Order.updateOne({ $or: match }, { $set: { refundStatus } });
  if (refundStatus === 'processed') {
    const orderId = refund.orderId && mongoose.Types.ObjectId.isValid(String(refund.orderId)) ? String(refund.orderId) : '';
    if (orderId) {
      const { considerTipReversal } = await import('../rider-earnings/tip.service');
      await considerTipReversal(orderId, 'Customer refund processed');
    }
  }
}

async function notifyCustomer(refund: IRefundRequest | Record<string, unknown>, title: string, body: string, status: string) {
  try {
    const customerId = String(refund.customerId ?? '');
    if (!mongoose.isValidObjectId(customerId) || !(await CustomerUser.exists({ _id: customerId }))) return;
    const refundId = String((refund as { _id?: unknown })._id || '');
    const created = await Notification.create({
      userId: new mongoose.Types.ObjectId(customerId),
      title,
      body,
      read: false,
      category: CATEGORIES.ORDER,
      data: {
        refundId,
        orderNumber: refund.orderNumber,
        type: 'refund_update',
        status,
        transactionId: String((refund as { providerReference?: string }).providerReference || (refund as { transactionId?: string }).transactionId || ''),
      },
      dedupeKey: `refund:${refundId}:${status}:${title}`,
      deliveryStatus: 'pending',
    });
    orderRealtime.publishInboxNotification(customerId, created);
  } catch (err) {
    logger.warn('Refund notification failed', { error: (err as Error).message });
  }
}

const rupees = (amount: unknown) => `₹${(Number(amount) || 0).toLocaleString('en-IN')}`;

/**
 * Asks Worldline to refund the captured UPI, card, or net-banking payment.
 * A gateway failure stays pending and records the error. It never marks the refund paid.
 */
export async function dispatchOriginalSourceRefund(refundId: string, actor: string): Promise<DispatchResult> {
  if (!mongoose.Types.ObjectId.isValid(refundId)) throw AppError.badRequest('Refund not found');
  const existing = await RefundRequest.findById(refundId);
  if (!existing) throw AppError.notFound('Refund');
  if (existing.refundMethod !== 'original_payment') return resultFrom(existing);
  if (existing.status === 'completed' || existing.status === 'processed' || existing.status === 'rejected') {
    return resultFrom(existing);
  }
  if (String(existing.providerReference || '').trim()) return resultFrom(existing);

  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS);
  const claimed = await RefundRequest.findOneAndUpdate(
    {
      _id: existing._id,
      refundMethod: 'original_payment',
      status: { $nin: ['completed', 'processed', 'rejected'] },
      $and: [
        { $or: [{ providerReference: '' }, { providerReference: null }, { providerReference: { $exists: false } }] },
        { $or: [{ dispatchClaimedAt: null }, { dispatchClaimedAt: { $exists: false } }, { dispatchClaimedAt: { $lt: staleBefore } }] },
      ],
    },
    { $set: { dispatchClaimedAt: new Date() } },
    { new: true },
  );
  if (!claimed) {
    const current = await RefundRequest.findById(refundId);
    if (current?.providerReference) return resultFrom(current);
    return { status: 'pending', orderStatus: 'pending', error: 'A refund to the original payment is already in progress' };
  }

  try {
    const sent = await refundWorldlinePayment({
      orderId: String(claimed.orderId || ''),
      amountInr: Number(claimed.amount) || 0,
    });
    if (!claimed.timeline) claimed.timeline = [];
    claimed.provider = 'worldline';
    claimed.providerReference = sent.reference;
    claimed.providerStatus = sent.statusCode;
    claimed.transactionId = sent.reference;
    claimed.directRefundError = '';
    claimed.dispatchClaimedAt = null;
    if (sent.outcome === 'completed') {
      claimed.status = 'completed';
      claimed.processedAt = new Date();
      claimed.completedAt = new Date();
      claimed.timeline.push({ status: 'completed', timestamp: new Date(), actor, note: sent.message });
      await claimed.save();
      await syncOrder(claimed, 'processed');
      await notifyCustomer(
        claimed,
        'Refund processed',
        `${rupees(claimed.amount)} for order ${claimed.orderNumber} has been refunded to your original payment method. Reference ${sent.reference}.`,
        'completed',
      );
      return resultFrom(claimed);
    }
    claimed.status = 'approved';
    claimed.timeline.push({ status: 'approved', timestamp: new Date(), actor, note: sent.message });
    await claimed.save();
    await syncOrder(claimed, 'approved');
    await notifyCustomer(
      claimed,
      'Refund on the way',
      `${rupees(claimed.amount)} for order ${claimed.orderNumber} was accepted by the bank. Reference ${sent.reference}.`,
      'approved',
    );
    return resultFrom(claimed);
  } catch (err) {
    const message = err instanceof AppError ? err.message : 'Worldline could not refund the original payment';
    if (!claimed.timeline) claimed.timeline = [];
    claimed.providerStatus = 'failed';
    claimed.directRefundError = message;
    claimed.dispatchClaimedAt = null;
    claimed.timeline.push({ status: 'pending', timestamp: new Date(), actor, note: message });
    await claimed.save();
    await notifyCustomer(
      claimed,
      'Refund needs a bank account',
      `${rupees(claimed.amount)} for order ${claimed.orderNumber} could not be sent to the original payment. Add the bank account you want the refund in.`,
      'pending',
    );
    logger.warn('Worldline refund was not sent', { refundId, error: message });
    return { status: 'pending', orderStatus: 'pending', error: message };
  }
}

async function openRefundForBankDetails(refundId: string): Promise<IRefundRequest> {
  if (!mongoose.Types.ObjectId.isValid(refundId)) throw AppError.notFound('Refund');
  const refund = await RefundRequest.findById(refundId);
  if (!refund) throw AppError.notFound('Refund');
  if (refund.status === 'completed' || refund.status === 'processed' || refund.status === 'rejected') {
    throw AppError.badRequest('This refund is already finished');
  }
  if (String(refund.providerReference || '').trim()) {
    throw AppError.badRequest('This refund is already with the original payment provider');
  }
  return refund;
}

/** Customer submits the account. Support still has to verify it before any transfer is queued. */
export async function submitCustomerBankAccount(customerId: string, refundId: string, input: BankAccountInput) {
  const refund = await openRefundForBankDetails(refundId);
  if (String(refund.customerId) !== String(customerId)) throw AppError.notFound('Refund');
  const directFailed = refund.refundMethod === 'original_payment' && Boolean(String(refund.directRefundError || '').trim());
  const awaitingAccount = refund.refundMethod === 'bank_transfer' && !String(refund.bankDetails?.accountNumber || '').trim();
  if (!directFailed && !awaitingAccount) {
    throw AppError.badRequest('This refund does not need a bank account');
  }
  const account = parseBankAccount(input);
  refund.refundMethod = 'bank_transfer';
  refund.bankDetails = account;
  refund.bankVerifiedAt = null;
  refund.bankVerifiedBy = '';
  refund.provider = '';
  refund.providerStatus = '';
  refund.timeline.push({
    status: refund.status,
    timestamp: new Date(),
    actor: 'customer',
    note: `Customer submitted bank account ending ${account.accountNumber.slice(-4)}`,
  });
  await refund.save();
  await notifyCustomer(
    refund,
    'Bank account received',
    `We received the account ending ${account.accountNumber.slice(-4)} for the ${rupees(refund.amount)} refund on order ${refund.orderNumber}. Support will verify it before sending the money.`,
    'bank_submitted',
  );
  return refund;
}

/**
 * Support confirms the account by entering the same number the customer gave,
 * or records it when the customer has not. Money is not sent here.
 */
export async function verifySupportBankAccount(refundId: string, input: BankAccountInput, actor: string) {
  const refund = await openRefundForBankDetails(refundId);
  const account = parseBankAccount(input);
  const existingNumber = String(refund.bankDetails?.accountNumber || '').trim();
  if (existingNumber && existingNumber !== account.accountNumber) {
    throw AppError.badRequest('Account number does not match the one the customer submitted');
  }
  const existingIfsc = String(refund.bankDetails?.ifsc || '').trim().toUpperCase();
  if (existingIfsc && existingIfsc !== account.ifsc) {
    throw AppError.badRequest('IFSC does not match the one the customer submitted');
  }
  refund.refundMethod = 'bank_transfer';
  refund.bankDetails = account;
  refund.bankVerifiedAt = new Date();
  refund.bankVerifiedBy = actor;
  refund.timeline.push({
    status: refund.status,
    timestamp: new Date(),
    actor,
    note: `Bank account ending ${account.accountNumber.slice(-4)} verified. Transfer has not been sent.`,
  });
  await refund.save();
  await notifyCustomer(
    refund,
    'Bank account verified',
    `The account ending ${account.accountNumber.slice(-4)} is verified for the ${rupees(refund.amount)} refund on order ${refund.orderNumber}. The transfer has not been sent yet.`,
    'bank_verified',
  );
  return refund;
}
