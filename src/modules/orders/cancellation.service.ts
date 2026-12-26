import mongoose from 'mongoose';
import { startOfIstDay } from '../../utils/istDate';
import { Order, IOrder } from './order.model';
import { CancellationPolicy, ICancellationPolicy } from './cancellation-policy.model';
import { RefundRequest } from './refund-request.model';
import { CustomerUser } from '../auth/auth.model';
import * as cartService from '../cart/cart.service';
import { creditWallet, refundWalletForFailedOrderPayment } from '../wallet/wallet.service';
import { undeliveredRefundPlan } from './undelivered-refund';
import { dispatchOriginalSourceRefund } from '../payments/refund-dispatch.service';
import { logger } from '../../utils/logger';
import * as orderRepo from './order.repository';
import { brandNoEmailAddress, brandText } from '../../config/brand';

function roundMoney(amount: unknown): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

/** Env overrides the saved policy. Payment timeouts are not customer cancels. */
function getEffectiveMaxCancellationsPerDay(policyValue?: number): number {
  const raw = process.env.CUSTOMER_MAX_CANCELLATIONS_PER_DAY;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const fromPolicy = Number(policyValue);
  if (Number.isFinite(fromPolicy) && fromPolicy >= 0) return Math.floor(fromPolicy);
  return 5;
}

type EffectivePolicy = Pick<ICancellationPolicy, 'allowedStatuses' | 'freeWindowMinutes' | 'cancellationFeePercent' | 'maxCancellationFee' | 'customerCanCancel' | 'autoRefundOnCancel' | 'refundMethod'> & {
  maxCancellationsPerDay: number;
};

async function getActivePolicy(paymentMethod?: string): Promise<EffectivePolicy> {
  let policy = await CancellationPolicy.findOne({ isActive: true, appliesTo: paymentMethod || 'all' }).lean();
  if (!policy) {
    policy = await CancellationPolicy.findOne({ isActive: true, appliesTo: 'all' }).lean();
  }
  // Default matches the policy schema enum + webapp UI (cancel until out for delivery).
  const base: EffectivePolicy = policy || {
    allowedStatuses: ['pending', 'confirmed', 'getting-packed'],
    freeWindowMinutes: 2,
    cancellationFeePercent: 0,
    maxCancellationFee: 0,
    customerCanCancel: true,
    autoRefundOnCancel: true,
    refundMethod: 'original_payment',
    maxCancellationsPerDay: 5,
  };
  return { ...base, maxCancellationsPerDay: getEffectiveMaxCancellationsPerDay(base.maxCancellationsPerDay) };
}

/**
 * Darkstore fulfillment-stage block (legacy checked `DarkstoreOrder.status` for
 * PICKING/PACKED/etc.) is deferred � the darkstore sub-app is out of scope for this pass, so
 * that extra guard is not ported. Policy-status + free-window + daily-cap checks below still
 * apply in full.
 */
export async function canCustomerCancel(userId: string, orderId: string): Promise<{ allowed: boolean; reason?: string; cancellationFee?: number; isPastFreeWindow?: boolean; policy?: EffectivePolicy }> {
  const order = await orderRepo.findOneForUserLean(orderId, userId);
  if (!order) return { allowed: false, reason: 'Order not found' };
  if (riderAlreadyPicked(order)) {
    return { allowed: false, reason: 'This order cannot be cancelled after the rider has picked it up' };
  }

  const policy = await getActivePolicy(order.paymentMethod?.methodType);

  if (!policy.customerCanCancel) return { allowed: false, reason: 'Customer cancellation is not allowed' };
  if (!policy.allowedStatuses.includes(order.status)) return { allowed: false, reason: `Cannot cancel order in "${order.status}" status` };

  const orderAge = (Date.now() - new Date(order.createdAt).getTime()) / 60000;
  const isPastFreeWindow = orderAge > policy.freeWindowMinutes;

  const todayStart = startOfIstDay();
  const todaysCancellations = await Order.countDocuments({
    userId,
    status: 'cancelled',
    timeline: { $elemMatch: { actor: 'customer', status: 'cancelled', timestamp: { $gte: todayStart } } },
  });
  if (todaysCancellations >= policy.maxCancellationsPerDay) return { allowed: false, reason: 'Daily cancellation limit reached' };

  let cancellationFee = 0;
  if (isPastFreeWindow && policy.cancellationFeePercent > 0) {
    cancellationFee = Math.min(order.totalBill * (policy.cancellationFeePercent / 100), policy.maxCancellationFee || Infinity);
  }

  return { allowed: true, cancellationFee, isPastFreeWindow, policy };
}

async function createCancelRefundRequest(
  order: IOrder,
  refundAmount: number,
  refundMethod: 'wallet' | 'bank_transfer' | 'original_payment',
  reason: string,
  bankAccount?: CancelRefundChoice['bankAccount'],
  meta?: { reasonCode?: string; channel?: 'self_service' | 'ops_adjustment'; actor?: string; note?: string },
) {
  const user = await CustomerUser.findById(order.userId).lean();
  const existing = await RefundRequest.findOne({ orderId: String(order._id), customerId: String(order.userId), status: { $in: ['pending', 'approved', 'processed'] } });
  if (existing) return existing;

  const note = meta?.note
    || (refundMethod === 'wallet'
      ? brandText('Customer chose a Selorg Wallet refund')
      : refundMethod === 'bank_transfer'
        ? 'Customer chose a bank transfer and entered account details'
        : 'Auto-created from customer order cancellation');

  const sourceTxnId = refundMethod === 'original_payment' ? await capturedWorldlineTxnId(order._id) : '';

  return RefundRequest.create({
    orderId: String(order._id),
    orderNumber: order.orderNumber || '',
    customerId: String(order.userId),
    customerName: (user as { name?: string; email?: string; phoneNumber?: string })?.name || (user as { email?: string })?.email || (user as { phoneNumber?: string })?.phoneNumber || 'Customer',
    customerEmail: (user as { email?: string })?.email || brandNoEmailAddress(),
    customerPhone: (user as { phoneNumber?: string })?.phoneNumber || '',
    reasonCode: meta?.reasonCode || 'customer_cancelled',
    reasonText: reason || 'Cancelled by customer',
    amount: refundAmount,
    currency: 'INR',
    status: 'pending',
    channel: meta?.channel || 'self_service',
    refundMethod,
    ...(sourceTxnId ? { sourceTxnId, provider: 'worldline' } : {}),
    bankDetails: refundMethod === 'bank_transfer' && bankAccount
      ? {
          accountHolder: bankAccount.accountHolder.trim(),
          accountNumber: bankAccount.accountNumber.trim(),
          ifsc: bankAccount.ifsc.trim().toUpperCase(),
          bankName: bankAccount.bankName.trim(),
        }
      : undefined,
    timeline: [{ status: 'pending', timestamp: new Date(), actor: meta?.actor || 'customer', note }],
  });
}

/** Captured Paynimo id, stored apart from the bank-refund reference Finance fills in later. */
async function capturedWorldlineTxnId(orderId: unknown): Promise<string> {
  const key = String(orderId || '');
  if (!mongoose.Types.ObjectId.isValid(key)) return '';
  const { WorldlinePayment } = await import('../payments/worldline-payment.model');
  const payment = await WorldlinePayment.findOne({
    orderId: new mongoose.Types.ObjectId(key),
    status: 'success',
    purpose: { $ne: 'wallet_topup' },
  }).sort({ createdAt: -1 }).select('txnId').lean() as { txnId?: string } | null;
  return String(payment?.txnId || '').trim();
}

function roundOrderMoney(amount: unknown): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

const PREPAID_METHOD_TYPES = new Set(['upi', 'card', 'digital', 'wallet', 'netbanking', 'credit_card', 'debit_card']);

async function sendOriginalPaymentRefund(order: IOrder, refundId: unknown, actor: string) {
  order.refundId = refundId as mongoose.Types.ObjectId;
  try {
    const sent = await dispatchOriginalSourceRefund(String(refundId), actor);
    order.refundStatus = sent.orderStatus;
  } catch (err) {
    logger.warn('original-payment refund was not sent', { orderId: String(order._id), error: (err as Error)?.message });
    order.refundStatus = 'pending';
  }
}

export interface CancelRefundChoice {
  method?: 'wallet' | 'bank_transfer' | 'original_payment';
  bankAccount?: {
    accountHolder: string;
    accountNumber: string;
    ifsc: string;
    bankName: string;
  };
}

function isPrepaidPaid(order: { paymentStatus?: string; paymentMethod?: { methodType?: string } }): boolean {
  if (order.paymentStatus !== 'paid') return false;
  const type = String(order.paymentMethod?.methodType || '').toLowerCase();
  if (type === 'cash' || type === 'cod') return false;
  return PREPAID_METHOD_TYPES.has(type);
}

function riderAlreadyPicked(order: { status?: string; riderStage?: string | null; pickedUpAt?: unknown }): boolean {
  if (order.pickedUpAt) return true;
  if (order.riderStage === 'picked_up' || order.riderStage === 'delivered') return true;
  return order.status === 'on-the-way' || order.status === 'arrived' || order.status === 'delivered';
}

/**
 * Wallet crediting below uses `wallet.service.ts`'s `creditWallet` (session-idempotent,
 * atomic) � NOT legacy `cancellationService.js`'s import from `autoRefundService.js`.
 * `autoRefundService.creditWallet(customerId, amount, refundId, orderId)` is a real,
 * unfixed legacy bug: it does a non-atomic read-modify-write (`wallet.balance += amount;
 * wallet.save()`) with no session and no idempotency key, and its `orderId` parameter is
 * never even used � so concurrent credits can race and lose money, and retries double-credit.
 * Deliberately not ported; using the safe `wallet.service.ts` version instead with distinct
 * `referenceId`s per case (`cancel-{orderId}` full refund, `cancel-wallet-{orderId}` partial
 * portion) for idempotency.
 */
export async function executeCancellation(userId: string, orderId: string, reason = '', choice?: CancelRefundChoice): Promise<IOrder | { error: string } | null> {
  const check = await canCustomerCancel(userId, orderId);
  if (!check.allowed) return { error: check.reason || 'Cannot cancel order' };

  const order = await orderRepo.findOneForUser(orderId, userId);
  if (!order) return { error: 'Order not found' };

  if (isPrepaidPaid(order) && choice?.method === 'bank_transfer' && !choice.bankAccount) {
    const gatewayTxn = await capturedWorldlineTxnId(order._id);
    if (!gatewayTxn) return { error: 'Enter the bank account for the transfer' };
  }

  const prepaidRefund = isPrepaidPaid(order);

  order.status = 'cancelled';
  order.cancellationReason = reason || 'Cancelled by customer';
  (order as { cancelledAt?: Date | null }).cancelledAt = new Date();
  (order as { cancellationSource?: string | null }).cancellationSource = 'customer';
  order.timeline.push({ status: 'cancelled', timestamp: new Date(), note: reason || 'Cancelled by customer', actor: 'customer' });

  const isUnreleasedGateway = order.fulfillmentReleased === false && (order.paymentMethod?.methodType === 'card' || order.paymentMethod?.methodType === 'upi' || order.paymentMethod?.methodType === 'digital');
  if (isUnreleasedGateway && !prepaidRefund) {
    order.paymentStatus = 'failed';
  }

  // Unpaid partial-wallet orders: restore the wallet debit when customer cancels before online pay.
  if (isUnreleasedGateway && Number(order.walletDeduction) > 0 && !order.walletRefundedAt) {
    try {
      const claimedRefund = await Order.findOneAndUpdate({ _id: order._id, walletDeduction: { $gt: 0 }, walletRefundedAt: null }, { $set: { walletRefundedAt: new Date() } }, { new: true });
      if (claimedRefund) {
        const result = await refundWalletForFailedOrderPayment(userId, Number(order.walletDeduction), order._id, {
          description: `Wallet restored after cancelling order ${order.orderNumber || order._id}`,
        });
        if (result && 'error' in result) {
          await Order.updateOne({ _id: order._id }, { $set: { walletRefundedAt: null } });
        } else {
          order.walletRefundedAt = claimedRefund.walletRefundedAt || new Date();
        }
      }
    } catch (e) {
      logger.warn('wallet restore on cancel failed (non-blocking)', { orderId: String(order._id), error: (e as Error)?.message });
    }
  }

  let refundAmount = 0;
  let refundMethod = check.policy?.refundMethod || 'original_payment';
  const walletAlreadyReturned = order.walletRefundedAt ? Math.max(0, Number(order.walletDeduction) || 0) : 0;
  const grossRefund = Math.max(0, roundMoney(Number(order.totalBill || 0) - (check.cancellationFee || 0)));
  const refundBudget = Math.max(0, roundMoney(grossRefund - walletAlreadyReturned));
  const walletStillHeld = order.walletRefundedAt ? 0 : Math.max(0, Number(order.walletDeduction) || 0);
  const walletPortion = Math.min(refundBudget, walletStillHeld);
  const externalRefund = Math.max(0, roundMoney(refundBudget - walletPortion));

  if (prepaidRefund && choice?.method) {
    refundAmount = roundMoney(walletPortion + externalRefund);
    if (refundAmount > 0) {
      order.refundAmount = refundAmount;
      order.refundStatus = 'pending';
      if (choice.method === 'wallet') {
        await creditWallet(userId, refundAmount, {
          source: 'refund',
          description: `Refund for cancelled order ${order.orderNumber || order._id}`,
          referenceId: `cancel-${order._id}`,
          referenceType: 'order',
        });
        order.refundStatus = 'processed';
        refundMethod = 'wallet';
      } else {
        if (walletPortion > 0) {
          await creditWallet(userId, walletPortion, {
            source: 'refund',
            description: `Partial wallet refund for cancelled order ${order.orderNumber || order._id}`,
            referenceId: `cancel-wallet-${order._id}`,
            referenceType: 'order',
          });
        }
        if (externalRefund > 0) {
          const gatewayTxn = choice.method === 'original_payment' || Boolean(await capturedWorldlineTxnId(order._id));
          if (gatewayTxn) {
            const refund = await createCancelRefundRequest(order, externalRefund, 'original_payment', reason);
            await sendOriginalPaymentRefund(order, refund._id, 'customer');
          } else {
            const refund = await createCancelRefundRequest(order, externalRefund, 'bank_transfer', reason, choice.bankAccount);
            order.refundId = refund._id as mongoose.Types.ObjectId;
          }
        } else {
          order.refundStatus = 'processed';
          refundMethod = 'wallet';
        }
      }
    }
  } else if ((check.policy?.autoRefundOnCancel || prepaidRefund) && order.paymentMethod?.methodType !== 'cash' && order.paymentStatus === 'paid') {
    refundAmount = refundBudget;
    if (refundAmount > 0 || walletPortion > 0) {
      order.refundAmount = roundMoney(walletPortion + externalRefund);
      order.refundStatus = 'pending';

      const isFullWalletPay = order.paymentMethod?.methodType === 'wallet';

      if (isFullWalletPay || refundMethod === 'wallet') {
        const credit = roundMoney(walletPortion + externalRefund);
        if (credit > 0) {
          await creditWallet(userId, credit, {
            source: 'refund',
            description: `Refund for cancelled order ${order.orderNumber || order._id}`,
            referenceId: `cancel-${order._id}`,
            referenceType: 'order',
          });
          order.refundStatus = 'processed';
          refundMethod = 'wallet';
        }
      } else if (walletPortion > 0) {
        await creditWallet(userId, walletPortion, {
          source: 'refund',
          description: `Partial wallet refund for cancelled order ${order.orderNumber || order._id}`,
          referenceId: `cancel-wallet-${order._id}`,
          referenceType: 'order',
        });
        if (externalRefund > 0) {
          if (refundMethod === 'manual') {
            order.refundStatus = 'pending';
          } else {
            try {
              const refund = await createCancelRefundRequest(order, externalRefund, 'original_payment', reason);
              await sendOriginalPaymentRefund(order, refund._id, 'system');
            } catch {
              // Non-blocking, matches legacy.
            }
          }
        } else {
          order.refundStatus = 'processed';
          refundMethod = 'wallet';
        }
      } else if (refundMethod === 'manual') {
        order.refundStatus = 'pending';
      } else if (externalRefund > 0) {
        try {
          const refund = await createCancelRefundRequest(order, externalRefund, 'original_payment', reason);
          await sendOriginalPaymentRefund(order, refund._id, 'system');
        } catch {
          // Non-blocking, matches legacy.
        }
      }
    }
  }

  await order.save();
  const { considerTipReversal } = await import('../rider-earnings/tip.service');
  await considerTipReversal(String(order._id), `Order ${order.orderNumber || order._id} was cancelled`);

  if (isUnreleasedGateway && order.cartRestoredAt == null) {
    const restoreClaim = await Order.updateOne({ _id: order._id, cartRestoredAt: null }, { $set: { cartRestoredAt: new Date() } });
    if (restoreClaim.modifiedCount === 1) {
      try {
        await cartService.restoreCartFromOrder(userId, order.items as unknown as Array<Record<string, unknown>>);
      } catch {
        // Non-blocking, matches legacy.
      }
    }
  }

  // Order-status and refund-outcome notifications (legacy `sendOrderStatusNotification` /
  // `sendRefundNotification`) deferred � see orders.service.ts's notifyOrderStatus doc comment.

  return order;
}

/**
 * Refunds a delivery that was cancelled before the customer received it.
 * Idempotent: wallet credits are keyed by the order id, and an existing refund
 * request is reused. Cash orders are left untouched because nothing was captured
 * and the rider is not paid.
 */
export async function settleUndeliveredCancellationRefund(
  orderId: string,
  reason: string,
): Promise<{ refunded: boolean; amount: number }> {
  if (!mongoose.isValidObjectId(orderId)) return { refunded: false, amount: 0 };
  const order = await Order.findById(orderId);
  if (!order || order.status !== 'cancelled') return { refunded: false, amount: 0 };

  const plan = undeliveredRefundPlan(order);
  if (plan.action === 'none') {
    return { refunded: plan.reason === 'already_settled', amount: order.refundAmount || 0 };
  }

  const userId = String(order.userId);
  if (plan.walletCredit > 0) {
    const credited = await creditWallet(userId, plan.walletCredit, {
      source: 'refund',
      description: `Refund for cancelled order ${order.orderNumber || order._id}`,
      referenceId: `${plan.walletReference}-${order._id}`,
      referenceType: 'order',
    });
    if (credited && 'error' in credited) {
      logger.warn('[rider-cancel] wallet refund failed', { orderId, error: credited.error });
      return { refunded: false, amount: 0 };
    }
  }

  const amount = roundMoney(plan.walletCredit + plan.externalRefund);
  order.refundAmount = amount;
  if (plan.externalRefund > 0) {
    const refund = await createCancelRefundRequest(
      order,
      plan.externalRefund,
      'original_payment',
      reason,
      undefined,
      {
        reasonCode: 'late_delivery',
        channel: 'ops_adjustment',
        actor: 'system',
        note: reason,
      },
    );
    await sendOriginalPaymentRefund(order, refund._id, 'system');
  } else {
    order.refundStatus = 'processed';
  }
  await order.save();
  const { considerTipReversal } = await import('../rider-earnings/tip.service');
  await considerTipReversal(String(order._id), `Order ${order.orderNumber || order._id} was cancelled`);
  return { refunded: true, amount };
}
