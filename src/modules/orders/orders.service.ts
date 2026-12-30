import mongoose from 'mongoose';
import { Order, IOrder } from './order.model';
import { WorldlinePayment } from '../payments/worldline-payment.model';
import { isEnabled as isOnlinePaymentEnabled } from '../payments/worldline.enabled';
import { CustomerAddress } from '../addresses/addresses.model';
import { PricingCoupon } from '../coupons/coupon.model';
import { CouponRedemption } from '../coupons/coupon-redemption.model';
import { calculatePricing, compareWithLegacy } from '../../services/pricing.service';
import * as cartService from '../cart/cart.service';
import { DarkStore } from '../store/dark-store.model';
import { DARKSTORE_SPACING_KM, matchServingDarkStore } from '../store/darkstore-network';
import { HHDItem, HHDOrder, HHDUser } from '../hhd/hhd.models';
import { PickerUser } from '../picker/picker.models';
import { emitOrderStatus } from '../../services/realtime.service';
import { emitAdminStatusToCustomer } from './admin-status-customer-notify';
import { notifyOps } from '../admin-inbox/admin-inbox.service';
import { notifyRiderAssigned } from '../../services/riderAssignment.notifier';
import { geocodeAddress } from '../../services/geocoding.service';
import { assertStockAllowsAsync, provisionMissingStoreInventory } from '../products/products.stock';
import { buildPaymentMethodPresentation, buildEstimatedDeliveryMessage } from './paymentMethodDisplay';
import * as orderRepo from './order.repository';
import { CustomerUser } from '../auth/auth.model';
import { executeCancellation, canCustomerCancel } from './cancellation.service';
import { getOrCreateWallet, debitWalletForOrder, refundWalletForFailedOrderPayment, roundInr } from '../wallet/wallet.service';
import { normalizeDeliveryTip } from '../rider-earnings/tip.rules';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import * as fulfillment from './fulfillment.service';
import {
  buildPricingLock,
  isPositivePrice,
  zeroPriceError,
  type PricingLine,
} from './order-pricing-guard';
import { runWithPlacementLock } from './order-placement-lock';
import { markOrderPaidAtomically } from './mark-order-paid';
import { brandText } from '../../config/brand';

export { canCustomerCancel };

const usePricingEngineForOrders = true;

/**
 * Cross-cutting order/payment lifecycle push notifications (legacy `notificationService.js`)
 * are NOT ported — that service is separate from the already-ported customer notification
 * inbox/preferences module and needs its own dedicated porting pass. Legacy itself treats
 * every notification call as non-blocking (wrapped in try/catch, errors swallowed) — a no-op
 * here preserves that same fire-and-forget contract without silently mis-behaving.
 */
function notifyOrderStatus(order: IOrder, status: string, opts?: Record<string, unknown>): void {
  void fulfillment.notifyCustomerOrderLifecycle(order, status, {
    actor: typeof opts?.actor === 'string' ? opts.actor : undefined,
    note: typeof opts?.note === 'string' ? opts.note : undefined,
  });
}
function notifyPaymentOutcome(order: IOrder, outcome: string, opts?: Record<string, unknown>): void {
  void fulfillment.notifyPaymentOutcome(order, outcome, {
    reason: typeof opts?.reason === 'string' ? opts.reason : undefined,
  });
}

async function runPostOrderIntegrations(
  userId: string,
  response: Record<string, unknown>,
  paymentStatus?: string,
  methodType?: string,
  totalBill?: number,
): Promise<void> {
  await fulfillment.runPostOrderIntegrations(userId, response, paymentStatus, methodType, totalBill);
}

function isGatewayPrepayment(resolvedMethodType?: string): boolean {
  return resolvedMethodType === 'card' || resolvedMethodType === 'upi' || resolvedMethodType === 'digital';
}

/** Indian mobile: 10 digits starting 6–9. Accepts a leading 0 or 91. */
function normalizeIndianMobile(value: unknown): string | null {
  const digits = String(value || '').replace(/\D/g, '');
  let mobile = digits;
  if (digits.length === 12 && digits.startsWith('91')) mobile = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) mobile = digits.slice(1);
  else if (digits.length !== 10) return null;
  return /^[6-9]\d{9}$/.test(mobile) ? mobile : null;
}

function isWalletCheckoutRequest(methodType?: string): boolean {
  const key = String(methodType || '').trim().toLowerCase();
  return key === 'wallet' || key === 'selorg_wallet';
}

function roundOrderMoney(amount: unknown): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

function buildDeliveryAddressString(address: Record<string, unknown> | null | undefined): string {
  if (!address || typeof address !== 'object') return '';
  return [address.line1, address.line2, address.landmark, address.city, address.state, address.pincode]
    .filter(Boolean)
    .map(String)
    .join(', ')
    .trim();
}

interface OrderItemLine {
  id: string;
  productId: string;
  productName: string;
  variantId: string;
  variantSize: string;
  quantity: number;
  price: number;
  originalPrice?: number;
  image: string;
  itemStatus: string;
  substituteProductName: string;
}

/** Faithful port of legacy `formatOrderForApp` — response shape consumers depend on. */
function formatOrderForApp(o: Record<string, unknown> & { _worldlinePayment?: Record<string, unknown> | null }): Record<string, unknown> {
  const paymentPresentation = buildPaymentMethodPresentation(o as never, o._worldlinePayment || null);
  const paymentMethod = o.paymentMethod as Record<string, unknown> | undefined;
  const paymentMethodPayload = paymentMethod
    ? {
        id: o.paymentMethodId || '',
        type: paymentMethod.methodType || 'cash',
        last4: paymentMethod.last4,
        instrument: paymentMethod.instrument || paymentPresentation.instrument || '',
        displayLabel: paymentMethod.displayLabel || paymentPresentation.display || '',
        paymentMode: paymentMethod.paymentMode || '',
        display: paymentPresentation.display,
        detailDisplay: paymentPresentation.detailDisplay || paymentPresentation.display,
        lines: paymentPresentation.lines,
      }
    : {
        id: '',
        type: 'cash',
        display: 'Cash on Delivery',
        detailDisplay: 'Cash on Delivery',
        lines: [{ label: 'Cash on Delivery', amount: null }],
      };

  const items = (o.items as Array<Record<string, unknown>>) || [];
  const deliveryAddress = o.deliveryAddress as Record<string, unknown> | undefined;
  const walletDeduction = Number(o.walletDeduction) || 0;
  const totalBill = Number(o.totalBill) || 0;
  const methodType = paymentMethod?.methodType as string | undefined;

  const onlineAmountDue = (() => {
    if (walletDeduction > 0) {
      if (o.onlineAmountDue != null && Number(o.onlineAmountDue) >= 0) return Number(o.onlineAmountDue);
      return Math.max(0, roundOrderMoney(totalBill - walletDeduction));
    }
    if (isGatewayPrepayment(methodType)) return totalBill;
    return 0;
  })();

  const requiresOnlinePayment = (() => {
    if (!isGatewayPrepayment(methodType)) return false;
    if (o.paymentStatus === 'paid' || o.status === 'cancelled') return false;
    const due = walletDeduction > 0 ? (o.onlineAmountDue != null && Number(o.onlineAmountDue) >= 0 ? Number(o.onlineAmountDue) : Math.max(0, roundOrderMoney(totalBill - walletDeduction))) : totalBill;
    return due > 0 && o.paymentStatus === 'pending';
  })();

  return {
    id: String(o._id),
    orderNumber: o.orderNumber,
    items: items.map((it, index): OrderItemLine => ({
      id: String(it._id || `${it.productId || 'item'}-${index}`),
      productId: String(it.productId || ''),
      productName: (it.productName as string) || 'Item',
      variantId: (it.variantId as string) || '',
      variantSize: (it.variantSize as string) || '',
      quantity: it.quantity as number,
      price: it.price as number,
      originalPrice: it.originalPrice as number | undefined,
      image: (it.image as string) || '',
      itemStatus: (it.itemStatus as string) || 'pending',
      substituteProductName: (it.substituteProductName as string) || '',
    })),
    status: o.status,
    timeline: ((o.timeline as Array<Record<string, unknown>>) || []).map((t) => ({
      status: t.status,
      timestamp: t.timestamp,
      note: t.note || '',
      actor: t.actor || '',
    })),
    cancellationReason: o.cancellationReason || '',
    cancelledAt: o.cancelledAt ? new Date(o.cancelledAt as string).toISOString() : null,
    cancellationSource: o.cancellationSource || null,
    deliveryAddress: deliveryAddress
      ? {
          id: String(o.addressId || ''),
          address: [deliveryAddress.line1, deliveryAddress.line2].filter(Boolean).join(', '),
          line1: deliveryAddress.line1 || '',
          line2: deliveryAddress.line2 || '',
          city: deliveryAddress.city,
          state: deliveryAddress.state || '',
          pincode: deliveryAddress.pincode || '',
          landmark: deliveryAddress.landmark,
          latitude: typeof deliveryAddress.latitude === 'number' ? deliveryAddress.latitude : undefined,
          longitude: typeof deliveryAddress.longitude === 'number' ? deliveryAddress.longitude : undefined,
        }
      : {},
    deliveryNotes: o.deliveryNotes || '',
    deliveryMode: o.deliveryMode || 'express',
    deliverySlotId: o.deliverySlotId || '',
    deliverySlotLabel: o.deliverySlotLabel || '',
    scheduledWindowStart: o.scheduledWindowStart
      ? new Date(o.scheduledWindowStart as string).toISOString()
      : null,
    scheduledWindowEnd: o.scheduledWindowEnd
      ? new Date(o.scheduledWindowEnd as string).toISOString()
      : null,
    paymentMethod: paymentMethodPayload,
    paymentMethodDisplay: paymentPresentation.detailDisplay || paymentPresentation.display,
    estimatedDeliveryMessage: buildEstimatedDeliveryMessage(o as {
      status?: string;
      deliveryMode?: string;
      deliverySlotLabel?: string;
      scheduledWindowStart?: Date | string | null;
      scheduledWindowEnd?: Date | string | null;
      estimatedDelivery?: Date | string | null;
    }),
    itemTotal: o.itemTotal,
    adjustedTotal: o.adjustedTotal,
    totalTax: o.totalTax || 0,
    handlingCharge: o.handlingCharge,
    deliveryFee: o.deliveryFee,
    deliveryTip: o.deliveryTip || 0,
    discount: o.discount,
    couponCode: o.checkoutCouponCode || '',
    pricingSnapshot: o.pricingSnapshot || null,
    walletDeduction,
    onlineAmountDue,
    requiresOnlinePayment,
    totalBill: o.totalBill,
    createdAt: o.createdAt ? new Date(o.createdAt as string).toISOString() : null,
    estimatedDelivery: o.estimatedDelivery,
    deliveredAt: o.deliveredAt,
    refundId: o.refundId ? String(o.refundId) : null,
    refundStatus: o.refundStatus || 'none',
    refundAmount: o.refundAmount || 0,
    ratingScore: o.ratingScore,
    ratingComment: o.ratingComment || '',
    paymentStatus: o.paymentStatus || 'pending',
    storeId: o.storeId ? String(o.storeId) : null,
    riderId: o.riderId ? String(o.riderId) : null,
    pickerId: o.pickerId ? String(o.pickerId) : null,
    riderStage: o.riderStage || null,
    preparationStage: o.preparationStage || null,
    bagCode: o.bagCode || null,
    offerHubKey: o.offerHubKey || null,
    dispatchBay: o.dispatchBay || null,
    acceptedAt: o.acceptedAt || null,
    pickedUpAt: o.pickedUpAt || null,
  };
}

export async function listOrders(userId: string, page = 1, limit = 20, status?: string) {
  const uid = new mongoose.Types.ObjectId(userId);
  const query: Record<string, unknown> = {};
  if (status) query.status = status;
  const skip = (Math.max(1, page) - 1) * limit;
  const [ordersSnapshot, total] = await Promise.all([orderRepo.listForUser(uid, query, skip, limit), orderRepo.countForUser(uid, query)]);
  // Reconcile unpaid gateway rows only; re-fetch the page only when reconciliation mutated state.
  const mutated = await reconcileWorldlinePaymentsForOrderList(userId, ordersSnapshot as unknown as Array<Record<string, unknown>>);
  const orders = mutated ? await orderRepo.listForUser(uid, query, skip, limit) : ordersSnapshot;
  return {
    data: orders.map((o) => formatOrderForApp(o as unknown as Record<string, unknown>)),
    pagination: { page: Math.max(1, page), limit, total, totalPages: Math.ceil(total / limit) || 1 },
  };
}

export async function getOrderById(userId: string, orderId: string) {
  let order = await orderRepo.findOneForUserLean(orderId, userId);
  if (!order) return null;
  await reconcileOrderWithLatestWorldlinePayment(userId, order as unknown as Record<string, unknown>);
  order = await orderRepo.findOneForUserLean(orderId, userId);
  if (!order) return null;

  const worldlinePayment = await WorldlinePayment.findOne({ orderId: order._id, purpose: { $ne: 'wallet_topup' } })
    .sort({ createdAt: -1 })
    .lean();

  return formatOrderForApp({ ...order, _worldlinePayment: worldlinePayment || null } as unknown as Record<string, unknown>);
}

/**
 * Restore wallet funds taken for a partial-wallet order when online payment is voided.
 * Idempotent via `Order.walletRefundedAt` + the wallet ledger's unique reference index.
 */
async function refundWalletDeductionOnVoid(orderDoc: IOrder): Promise<{ skipped: true; reason: string } | { ok: true; credited: number; alreadyCredited: boolean } | { error: string }> {
  const deduction = roundOrderMoney(orderDoc?.walletDeduction);
  if (!(deduction > 0)) return { skipped: true, reason: 'no_deduction' };
  if (orderDoc.walletRefundedAt) return { skipped: true, reason: 'already_refunded' };

  const claimed = await Order.findOneAndUpdate(
    { _id: orderDoc._id, walletDeduction: { $gt: 0 }, walletRefundedAt: null },
    { $set: { walletRefundedAt: new Date() } },
    { new: true },
  );
  if (!claimed) return { skipped: true, reason: 'claim_failed' };

  try {
    const result = await refundWalletForFailedOrderPayment(claimed.userId, deduction, claimed._id, {
      description: `Wallet restored for cancelled order ${claimed.orderNumber || claimed._id}`,
    });
    if ('error' in result) {
      // Allow a later retry to re-attempt the credit.
      await Order.updateOne({ _id: claimed._id }, { $set: { walletRefundedAt: null } });
      logger.warn('wallet void refund failed', { orderId: String(claimed._id), error: result.error });
      return { error: result.error };
    }
    return { ok: true, credited: 'credited' in result ? result.credited : 0, alreadyCredited: 'alreadyCredited' in result ? !!result.alreadyCredited : false };
  } catch (err) {
    await Order.updateOne({ _id: claimed._id }, { $set: { walletRefundedAt: null } });
    logger.warn('wallet void refund exception', { orderId: String(claimed._id), error: (err as Error)?.message });
    return { error: (err as Error)?.message || 'wallet refund failed' };
  }
}

/**
 * After verified online payment: coupon redemption, clear cart, ops integrations, notify.
 * Idempotent via `fulfillmentReleased` atomic claim — pure DB logic, no gateway call, so
 * faithfully portable even though the gateway integration itself is out of scope.
 */
export async function releaseOrderFulfillment(orderId: string): Promise<{ ok?: true; error?: string; skipped?: boolean; reason?: string }> {
  const order = await orderRepo.findById(orderId);
  if (!order) return { error: 'Order not found' };
  if (order.fulfillmentReleased !== false) return { skipped: true };
  if (order.status === 'cancelled') {
    return { skipped: true, reason: 'cancelled' };
  }
  const methodType = order.paymentMethod?.methodType;
  if (methodType !== 'card' && methodType !== 'upi' && methodType !== 'digital') {
    return { error: 'Release only applies to online payment orders' };
  }
  if (order.paymentStatus !== 'paid') {
    return { error: 'Payment not confirmed' };
  }

  // Claim before side effects so concurrent webhook/complete/status retries cannot
  // double-run cart clear / post-order integrations. Matches walletCredited settlement.
  // If the cart/coupon transaction fails, roll the claim back so reconciliation can retry.
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, fulfillmentReleased: false, status: { $ne: 'cancelled' }, paymentStatus: 'paid' },
    { $set: { fulfillmentReleased: true } },
    { new: true },
  );
  if (!claimed) return { skipped: true, reason: 'already_released' };

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const releasedCoupon = (claimed.pricingSnapshot as { appliedCoupon?: { status?: string } } | undefined)?.appliedCoupon;
      if (claimed.checkoutCouponCode && releasedCoupon?.status === 'applied') {
        const normalizedCode = String(claimed.checkoutCouponCode).trim().toUpperCase();
        const couponDoc = await PricingCoupon.findOne({ code: normalizedCode }).session(session);
        if (couponDoc) {
          const existingRedemption = await CouponRedemption.findOne({ couponId: couponDoc._id, userId: claimed.userId, orderId: claimed._id }).session(session);
          if (!existingRedemption) {
            await CouponRedemption.create([{ couponId: couponDoc._id, userId: claimed.userId, orderId: claimed._id, discountApplied: claimed.discount || 0 }], { session });
            await PricingCoupon.updateOne({ _id: couponDoc._id }, { $inc: { usageCount: 1 } }, { session });
          }
        }
      }
      await cartService.clearCart(String(claimed.userId), session);
    });
  } catch (err) {
    await Order.updateOne({ _id: claimed._id, fulfillmentReleased: true }, { $set: { fulfillmentReleased: false } });
    logger.warn('releaseOrderFulfillment rolled back claim after transaction failure', {
      orderId: String(claimed._id),
      error: (err as Error)?.message,
    });
    return { error: (err as Error)?.message || 'fulfillment release failed' };
  } finally {
    await session.endSession();
  }

  await cartService.invalidateCartGetCache();

  const populated = await orderRepo.findByIdLean(String(claimed._id));
  const response = formatOrderForApp(populated as unknown as Record<string, unknown>);
  await runPostOrderIntegrations(String(claimed.userId), response, 'paid', methodType, claimed.totalBill);
  notifyPaymentOutcome(claimed, 'success');
  return { ok: true };
}

/** Failed/cancelled online payment before fulfillment: cancel order and restore cart from order lines. */
export async function voidUnpaidOnlineOrder(userId: string, orderId: string, reason = '', outcome: 'failed' | 'cancelled' | 'timeout' = 'failed'): Promise<{ ok?: true; error?: string; skipped?: boolean }> {
  const order = await orderRepo.findOneForUserLean(orderId, new mongoose.Types.ObjectId(userId));
  if (!order) return { error: 'Order not found' };
  const methodType = order.paymentMethod?.methodType;
  if (methodType !== 'card' && methodType !== 'upi' && methodType !== 'digital') return { skipped: true };
  if (order.fulfillmentReleased === true) return { skipped: true };

  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, userId: new mongoose.Types.ObjectId(userId), status: { $ne: 'cancelled' }, fulfillmentReleased: { $ne: true }, paymentStatus: { $ne: 'paid' } },
    {
      $set: { status: 'cancelled', paymentStatus: 'failed', cancellationReason: reason || 'Payment failed or cancelled' },
      $push: { timeline: { status: 'cancelled', timestamp: new Date(), note: reason || 'Payment failed or cancelled', actor: 'system' } },
    },
    { new: true },
  );
  if (!claimed) return { ok: true, skipped: true };

  await fulfillment.releaseInventoryForOrder(claimed);
  await refundWalletDeductionOnVoid(claimed);

  if (claimed.cartRestoredAt == null) {
    const restoreClaim = await Order.updateOne({ _id: claimed._id, cartRestoredAt: null }, { $set: { cartRestoredAt: new Date() } });
    if (restoreClaim.modifiedCount === 1) {
      await cartService.restoreCartFromOrder(userId, claimed.items as unknown as Array<Record<string, unknown>>);
    }
  }

  const validOutcome = (['failed', 'cancelled', 'timeout'] as const).includes(outcome) ? outcome : 'failed';
  notifyPaymentOutcome(claimed, validOutcome, { reason: reason || '' });
  return { ok: true };
}

/** Align `customer_orders` with verified state from `worldline_payments` (latest attempt).
 *  Returns true when order/payment state may have changed (caller should re-read). */
export async function reconcileOrderWithLatestWorldlinePayment(userId: string, orderLean: Record<string, unknown>): Promise<boolean> {
  if (!orderLean?._id) return false;
  const paymentMethod = orderLean.paymentMethod as Record<string, unknown> | undefined;
  const methodType = paymentMethod?.methodType as string | undefined;
  if (!isGatewayPrepayment(methodType)) return false;

  const orderId = String(orderLean._id);
  const latest = await WorldlinePayment.findOne({ orderId: new mongoose.Types.ObjectId(orderId), standaloneCheckout: { $ne: true } })
    .sort({ attemptNo: -1 })
    .lean();

  if (!latest) {
    const ttlMinutes = parseInt(process.env.PENDING_PAYMENT_TTL_MINUTES || '30', 10);
    const ageMs = Date.now() - new Date((orderLean.createdAt as string) || 0).getTime();
    if (orderLean.status === 'pending' && orderLean.paymentStatus !== 'paid' && orderLean.fulfillmentReleased === false && ageMs > ttlMinutes * 60 * 1000) {
      await voidUnpaidOnlineOrder(userId, orderId, 'Payment was not completed in time', 'timeout');
      return true;
    }
    return false;
  }

  const order = await orderRepo.findOneForUser(orderId, new mongoose.Types.ObjectId(userId));
  if (!order) return false;
  if (!isGatewayPrepayment(order.paymentMethod?.methodType)) return false;

  // Live gateway inquiry before any void — client_abort / missed return must not
  // cancel a bank-debited order while Worldline still shows capture pending/success.
  if (latest.status !== 'success' || latest.verificationError !== 'none') {
    try {
      const { reconcileOpenPaymentWithGateway } = await import('../payments/worldline.service');
      await reconcileOpenPaymentWithGateway(String(latest._id));
    } catch (e) {
      logger.warn('reconcileOpenPaymentWithGateway during order reconcile failed', {
        orderId,
        error: (e as Error)?.message,
      });
    }
  }

  const freshLatest = await WorldlinePayment.findOne({ orderId: new mongoose.Types.ObjectId(orderId), standaloneCheckout: { $ne: true } })
    .sort({ attemptNo: -1 })
    .lean();
  if (!freshLatest) return false;
  const payment = freshLatest;
  const verified = payment.verificationError === 'none';
  const source = String((payment as { verificationSource?: string }).verificationSource || '');

  if (payment.status === 'success' && verified) {
    const freshOrder = await orderRepo.findOneForUser(orderId, new mongoose.Types.ObjectId(userId));
    if (!freshOrder) return false;
    if (freshOrder.status === 'cancelled') return false;
    const paidOutcome = await markOrderPaidAtomically(orderId, payment as unknown as Record<string, unknown>);
    if (paidOutcome === 'cancelled') return false;
    if (paidOutcome === 'paid' || paidOutcome === 'already_paid') {
      await releaseOrderFulfillment(orderId);
      return true;
    }
    return false;
  }

  // Never void from a client_abort row or unverified decline — wait for gateway truth.
  if (source === 'client_abort' && payment.status !== 'success') {
    return false;
  }

  if ((payment.status === 'failed' || payment.status === 'cancelled') && verified && source === 'reconciliation') {
    if (order.fulfillmentReleased !== true) {
      await voidUnpaidOnlineOrder(userId, orderId, payment.statusMessage || 'Payment failed', payment.status === 'cancelled' ? 'cancelled' : 'failed');
      return true;
    }
    return false;
  }

  if (
    (payment.status === 'failed' || payment.status === 'cancelled') &&
    verified &&
    (source === 'gateway_return' || source === 'app_complete') &&
    order.status === 'pending' &&
    order.paymentStatus !== 'paid' &&
    order.fulfillmentReleased === false
  ) {
    await voidUnpaidOnlineOrder(userId, orderId, payment.statusMessage || 'Payment failed', payment.status === 'cancelled' ? 'cancelled' : 'failed');
    return true;
  }

  if (!['success', 'failed', 'cancelled'].includes(payment.status)) {
    // Leave open attempts alone here. The Worldline reconciliation job inquires
    // and voids only after the gateway confirms a decline (or 24h ops alert).
    return false;
  }
  return false;
}

async function reconcileWorldlinePaymentsForOrderList(userId: string, ordersLean: Array<Record<string, unknown>>): Promise<boolean> {
  if (!ordersLean?.length) return false;
  let mutated = false;
  for (const o of ordersLean) {
    const paymentMethod = o.paymentMethod as Record<string, unknown> | undefined;
    if (!isGatewayPrepayment(paymentMethod?.methodType as string | undefined)) continue;
    // Ordinary settled rows: skip Worldline lookups on list (detail path still reconciles).
    const status = String(o.status || '');
    const paymentStatus = String(o.paymentStatus || '');
    if (paymentStatus === 'paid' && status !== 'pending' && status !== 'cancelled') continue;
    if (status === 'delivered' || status === 'completed' || status === 'cancelled') continue;
    if (await reconcileOrderWithLatestWorldlinePayment(userId, o)) mutated = true;
  }
  return mutated;
}

interface CreateOrderBody {
  items: Array<{ productId: string; variantId?: string; quantity?: number }>;
  addressId: string;
  paymentMethodId?: string;
  paymentMethodType?: string;
  couponCode?: string;
  deliveryTip?: number;
  deliveryNotes?: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  deliverySlotOptionId?: string;
  deliveryMode?: 'express' | 'scheduled';
}

export async function createOrder(userId: string, body: CreateOrderBody): Promise<Record<string, unknown> | { error: string; statusCode?: number; code?: string }> {
  const items = body?.items;
  if (!items || !Array.isArray(items) || items.length === 0) return { error: 'Items required' };
  return runWithPlacementLock(userId, () => placeOrderForUser(userId, body));
}

async function placeOrderForUser(userId: string, body: CreateOrderBody): Promise<Record<string, unknown> | { error: string }> {
  const { items, addressId, paymentMethodId, paymentMethodType, couponCode, deliveryTip: rawDeliveryTip } = body || {};
  const tipCheck = normalizeDeliveryTip(rawDeliveryTip);
  if (!tipCheck.ok) return { error: tipCheck.error };
  const deliveryTip = tipCheck.amount;
  if (!items || !Array.isArray(items) || items.length === 0) return { error: 'Items required' };

  const address = await CustomerAddress.findOne({ _id: addressId, userId }).lean();
  if (!address) return { error: 'Address not found' };

  const account = await CustomerUser.findById(userId).select('name phoneNumber').lean();
  const accountPhone = normalizeIndianMobile(account?.phoneNumber);
  const customerName = String(body.customerName || account?.name || '').trim();
  const requestedPhone = String(body.customerPhone || '').trim();
  let customerPhone = accountPhone || '';
  if (requestedPhone) {
    const receiverPhone = normalizeIndianMobile(requestedPhone);
    if (!receiverPhone) {
      return { error: 'Enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.' };
    }
    if (customerName.length < 2) {
      return { error: 'Receiver name is required when ordering for someone else.' };
    }
    customerPhone = receiverPhone;
  }

  const { resolveDeliverySlotOption } = await import('../delivery/delivery.service');
  const slotOptionId = String(body.deliverySlotOptionId || (body.deliveryMode === 'scheduled' ? '' : 'now')).trim() || 'now';
  const resolvedSlot = await resolveDeliverySlotOption(slotOptionId);
  if ('error' in resolvedSlot) return { error: resolvedSlot.error };

  const deliveryMode = resolvedSlot.mode;
  const deliverySlotId = resolvedSlot.slotId || '';
  const deliverySlotLabel =
    deliveryMode === 'scheduled'
      ? `${resolvedSlot.title}${resolvedSlot.sub ? ` (${resolvedSlot.sub})` : ''}`
      : 'Express';
  const scheduledWindowStart = resolvedSlot.windowStart ? new Date(resolvedSlot.windowStart) : null;
  const scheduledWindowEnd = resolvedSlot.windowEnd ? new Date(resolvedSlot.windowEnd) : null;

  let deliveryLatitude = address.latitude;
  let deliveryLongitude = address.longitude;
  if (deliveryLatitude == null || deliveryLongitude == null) {
    const geo = await geocodeAddress(buildDeliveryAddressString(address as unknown as Record<string, unknown>));
    if (geo) {
      deliveryLatitude = geo.latitude;
      deliveryLongitude = geo.longitude;
    }
  }
  // The dark store whose 5 km radius covers this address owns the order. Stock is checked against that store only.
  if (deliveryLatitude == null || deliveryLongitude == null) {
    return { error: 'This address needs a map pin so it can be assigned to the dark store that covers it.' };
  }
  const servingStore = await matchServingDarkStore(Number(deliveryLatitude), Number(deliveryLongitude));
  if (!servingStore) {
    return { error: `This address is outside every dark store's ${DARKSTORE_SPACING_KM} km area.` };
  }
  const matchedStoreObjectId = servingStore.id;
  const matchedStoreCode = servingStore.code;

  let itemTotal = 0;
  let totalTax = 0;
  const orderItems: Array<Record<string, unknown>> = [];
  const preparedLines: Array<{ snapshot: Awaited<ReturnType<typeof cartService.resolveLineSnapshot>> & { error?: undefined }; qty: number }> = [];
  for (const line of items) {
    const snapshot = await cartService.resolveLineSnapshot(String(line.productId), line.variantId);
    if ('error' in snapshot) return { error: snapshot.error === 'Product not found' ? `Product not found: ${line.productId}` : snapshot.error };
    const qty = Math.max(1, line.quantity || 1);
    const key = `${snapshot.lineProductId}::${snapshot.lineVariantId || ''}`;
    const existing = preparedLines.find((row) => `${row.snapshot.lineProductId}::${row.snapshot.lineVariantId || ''}` === key);
    if (existing) existing.qty += qty;
    else preparedLines.push({ snapshot, qty });
  }
  for (const prepared of preparedLines) {
    const { catalogProduct, quantityPrice: price, originalPrice, variantSize, productName, lineProductId, lineVariantId, image, gstRate } = prepared.snapshot;
    const qty = prepared.qty;
    if (!isPositivePrice(price)) return zeroPriceError(productName);
    const stockCheck = await assertStockAllowsAsync(catalogProduct as never, qty, 0, 'set', {
      storeId: String(matchedStoreObjectId),
      inventoryOnly: true,
    });
    if (stockCheck.error) return { error: `${productName || 'Product'}: ${stockCheck.error}` };

    const lineTotal = price * qty;
    const taxAmount = lineTotal * (gstRate / (100 + gstRate));
    itemTotal += lineTotal;
    totalTax += taxAmount;

    orderItems.push({
      productId: lineProductId,
      productName,
      variantId: lineVariantId || '',
      variantSize,
      quantity: qty,
      price,
      originalPrice,
      hsnCode: String(catalogProduct.hsnCode || ''),
      gstRate,
      taxAmount,
      image: image || '',
    });
  }

  let deliveryFee = 0;
  let handlingCharge = 0;
  let discount = 0;
  let totalBill = itemTotal + deliveryFee + handlingCharge - discount + (deliveryTip || 0);

  const resolvedMethodType = paymentMethodType || (paymentMethodId ? 'card' : 'cash');

  const checkoutCouponCode = couponCode ? String(couponCode).trim().toUpperCase() : '';
  let engineResult: Awaited<ReturnType<typeof calculatePricing>> | null = null;
  try {
    engineResult = await calculatePricing({
      userId,
      cartItems: orderItems.map((it) => ({ productId: String(it.productId), variantId: (it.variantId as string) || null, quantity: it.quantity as number, baseUnitPrice: it.price as number })),
      couponCode: couponCode || null,
      zone: address.city || null,
      paymentMethod: resolvedMethodType,
      mode: 'order',
    });
    compareWithLegacy({ itemTotal, totalBill }, engineResult?.totals || {});
  } catch (err) {
    logger.error('pricing engine failed; refusing order', { error: (err as Error)?.message });
    return { error: 'We could not calculate this order total. Please try again.' };
  }

  if (!engineResult?.totals) {
    return { error: 'We could not calculate this order total. Please try again.' };
  }

  if (usePricingEngineForOrders && engineResult?.totals) {
    const safeTotals = engineResult.totals;
    discount = Number(safeTotals.discount) || 0;
    deliveryFee = Number(safeTotals.deliveryFee) || 0;
    handlingCharge = Number(safeTotals.handlingCharge) || 0;
    totalBill = (Number(safeTotals.finalAmount) || 0) + (deliveryTip || 0);
  }

  const orderNumber = await orderRepo.generateOrderNumber();
  const slaMinutes = Math.max(10, Number(process.env.DEFAULT_DELIVERY_SLA_MINUTES) || 30);
  const estimatedDelivery =
    deliveryMode === 'scheduled' && scheduledWindowEnd
      ? scheduledWindowEnd
      : new Date(Date.now() + slaMinutes * 60 * 1000);
  const etaMinutes =
    deliveryMode === 'scheduled' && scheduledWindowEnd
      ? Math.max(1, Math.round((scheduledWindowEnd.getTime() - Date.now()) / 60000))
      : slaMinutes;

  // --- Selorg Wallet checkout (full or partial) ---
  // Amounts are always computed server-side from live wallet balance + order total.
  let walletDeduction = 0;
  let onlineAmountDue = 0;
  let storedMethodType = resolvedMethodType;
  let storedPaymentMethodId = paymentMethodId || '';
  const walletCheckoutRequested = isWalletCheckoutRequest(resolvedMethodType);

  if (walletCheckoutRequested) {
    const wallet = await getOrCreateWallet(userId);
    if (!wallet.isActive) {
      return { error: brandText('Selorg Wallet is not available') };
    }
    const balance = roundInr(wallet.balance);
    if (!(balance > 0)) {
      return { error: brandText('Insufficient wallet balance. Please add money to your Selorg Wallet.') };
    }
    const bill = roundOrderMoney(totalBill);
    walletDeduction = roundOrderMoney(Math.min(balance, bill));
    onlineAmountDue = roundOrderMoney(bill - walletDeduction);
    if (onlineAmountDue <= 0) {
      storedMethodType = 'wallet';
      storedPaymentMethodId = 'selorg_wallet';
      onlineAmountDue = 0;
    } else {
      const minOnline = Number(process.env.WORLDLINE_MIN_AMOUNT_INR) || 1;
      if (onlineAmountDue < minOnline) {
        // Cannot open a Worldline session for a sub-minimum remainder.
        if (balance >= bill) {
          walletDeduction = bill;
          onlineAmountDue = 0;
          storedMethodType = 'wallet';
          storedPaymentMethodId = 'selorg_wallet';
        } else {
          return {
            error:
              `After applying your wallet, the remaining amount (₹${onlineAmountDue}) is below the minimum online payment of ₹${minOnline}. ` +
              'Please add money to your wallet to cover the full order, or pay online without using the wallet.',
          };
        }
      } else {
        storedMethodType = 'digital';
        storedPaymentMethodId = 'wallet_partial_worldline';
      }
    }
  }

  const pricingLock = buildPricingLock({
    lines: orderItems.map((it) => ({
      productId: String(it.productId),
      variantId: String(it.variantId || ''),
      quantity: Number(it.quantity),
      unitPrice: Number(it.price),
    })) as PricingLine[],
    itemTotal,
    totalTax,
    handlingCharge,
    deliveryFee,
    deliveryTip: deliveryTip || 0,
    discount,
    walletDeduction,
    onlineAmountDue,
    totalBill,
  });

  const deferFulfillment = isGatewayPrepayment(storedMethodType);
  // Without a gateway the order could never be paid and would only hold stock.
  if (deferFulfillment && !isOnlinePaymentEnabled()) {
    return { error: 'Online payment is not available right now. Please choose Cash on Delivery.' };
  }
  let paymentStatus: IOrder['paymentStatus'] = storedMethodType === 'cash' ? 'cod_pending' : 'pending';

  // The stock check accepts Sodakku products with no inventory row; the reservation below needs one.
  await provisionMissingStoreInventory(
    preparedLines.map(({ snapshot }) => ({ productId: String(snapshot.lineProductId), product: snapshot.catalogProduct as never })),
    String(matchedStoreObjectId),
  );

  const session = await mongoose.startSession();
  let order!: IOrder;
  try {
    await session.withTransaction(async () => {
      const orderObjectId = new mongoose.Types.ObjectId();

      if (walletCheckoutRequested && walletDeduction > 0) {
        const debit = await debitWalletForOrder(userId, walletDeduction, orderObjectId, { session, description: `Payment for order ${orderNumber}` });
        if ('error' in debit) {
          const err = new Error(debit.error) as Error & { code?: string };
          err.code = 'WALLET_DEBIT_FAILED';
          throw err;
        }
        if (storedMethodType === 'wallet') {
          paymentStatus = 'paid';
        }
      } else if (storedMethodType === 'wallet') {
        paymentStatus = 'paid';
      }

      const timelineNote =
        storedMethodType === 'wallet'
          ? brandText('Paid with Selorg Wallet')
          : walletDeduction > 0
            ? 'Partial wallet payment — awaiting online payment for remainder'
            : deferFulfillment
              ? 'Awaiting payment'
              : 'Order placed';

      const created = await orderRepo.create(
        [
          {
            _id: orderObjectId,
            userId: new mongoose.Types.ObjectId(userId),
            orderNumber,
            items: orderItems,
            status: 'pending',
            timeline: [{ status: 'pending', timestamp: new Date(), note: timelineNote, actor: 'customer' }],
            addressId: address._id,
            storeId: matchedStoreObjectId,
            offerHubKey: matchedStoreCode,
            distanceKm: servingStore.distanceKm,
            deliveryAddress: {
              line1: address.line1,
              line2: address.line2,
              city: address.city,
              state: address.state,
              pincode: address.pincode,
              landmark: address.label,
              latitude: deliveryLatitude,
              longitude: deliveryLongitude,
            },
            deliveryNotes: body.deliveryNotes || '',
            customerName,
            customerPhone,
            deliveryMode,
            deliverySlotId,
            deliverySlotLabel,
            scheduledWindowStart,
            scheduledWindowEnd,
            paymentMethodId: storedPaymentMethodId,
            paymentMethod: { methodType: storedMethodType, last4: '' },
            paymentStatus,
            itemTotal,
            totalTax,
            handlingCharge,
            deliveryFee,
            deliveryTip: deliveryTip || 0,
            discount,
            walletDeduction,
            onlineAmountDue,
            totalBill,
            pricingLock,
            estimatedDelivery,
            etaMinutes,
            pricingSnapshot: usePricingEngineForOrders ? engineResult : undefined,
            fulfillmentReleased: false,
            checkoutCouponCode: engineResult?.appliedCoupon?.status === 'applied' ? checkoutCouponCode : '',
          },
        ],
        session,
      );
      order = created[0];
      await fulfillment.reserveInventoryForOrder(order, session);

      const couponApplied = engineResult?.appliedCoupon?.status === 'applied';
      if (!deferFulfillment && couponApplied && checkoutCouponCode) {
        const normalizedCode = String(couponCode).trim().toUpperCase();
        const couponDoc = await PricingCoupon.findOne({ code: normalizedCode }).session(session);
        if (couponDoc) {
          const existingRedemption = await CouponRedemption.findOne({ couponId: couponDoc._id, userId: new mongoose.Types.ObjectId(userId), orderId: order._id }).session(session);
          if (!existingRedemption) {
            await CouponRedemption.create([{ couponId: couponDoc._id, userId: new mongoose.Types.ObjectId(userId), orderId: order._id, discountApplied: discount }], { session });
            await PricingCoupon.updateOne({ _id: couponDoc._id }, { $inc: { usageCount: 1 } }, { session });
          }
        }
      }

      // COD / full wallet: clear cart once persisted.
      // Online / partial wallet: keep cart until releaseOrderFulfillment.
      if (!deferFulfillment) {
        await cartService.clearCart(userId, session);
      }
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const message = (err as Error)?.message || '';
    if (code === 'OUT_OF_STOCK') {
      return { error: message || 'This item is out of stock at the store that delivers to this address.' };
    }
    if (code === 'WALLET_DEBIT_FAILED' || /insufficient wallet|wallet not available/i.test(message)) {
      return { error: message || 'Wallet payment failed' };
    }
    throw err;
  } finally {
    await session.endSession();
  }

  await cartService.invalidateCartGetCache();

  const populated = await orderRepo.findByIdLean(String(order._id));
  const response = formatOrderForApp(populated as unknown as Record<string, unknown>);
  response.debugPricing = engineResult || null;
  // Deviation from legacy (real bug fix, not a stylistic choice): legacy unconditionally
  // overwrote `requiresOnlinePayment`/`onlineAmountDue` here using the wallet-partial-payment
  // local vars, which stomped `formatOrderForApp`'s already-correct per-order computation back
  // to `false`/`0` for every *non-wallet* online order. `formatOrderForApp` already reads
  // `o.walletDeduction`/`o.onlineAmountDue` from the persisted order doc and handles both the
  // wallet-partial and non-wallet cases correctly (see order.controller-adjacent formatter) —
  // no override needed, wallet-partial included, now that wallet checkout is wired above.

  if (!deferFulfillment) {
    await runPostOrderIntegrations(userId, response, paymentStatus, storedMethodType, totalBill);
    await Order.updateOne({ _id: order._id }, { $set: { fulfillmentReleased: true } });
  }

  if (deferFulfillment) {
    await notifyOps({
      eventType: 'PAYMENT_PENDING',
      sourceService: 'orders.service',
      entityId: String(order._id),
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      storeId: String(order.storeId || order.offerHubKey || ''),
      customerName: order.customerName,
      amount: order.totalBill,
      status: order.paymentStatus,
      metadata: { hubKey: String(order.offerHubKey || '') },
    });
  }

  return response;
}

export async function cancelOrder(
  userId: string,
  orderId: string,
  reason?: string,
  refundChoice?: { method?: 'wallet' | 'bank_transfer' | 'original_payment'; bankAccount?: { accountHolder: string; accountNumber: string; ifsc: string; bankName: string } },
): Promise<Record<string, unknown> | { error: string } | null> {
  const result = await executeCancellation(userId, orderId, reason, refundChoice);
  if (!result) return null;
  if ('error' in result) return result;
  await fulfillment.onCustomerOrderCancelled(result);
  return formatOrderForApp(result.toObject());
}

const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['getting-packed', 'cancelled'],
  'getting-packed': ['on-the-way', 'cancelled'],
  'on-the-way': ['arrived', 'cancelled'],
  arrived: ['delivered', 'cancelled'],
};

const STATUS_ACTOR_MAP: Record<string, string> = {
  confirmed: 'system',
  'getting-packed': 'darkstore',
  'on-the-way': 'rider',
  arrived: 'rider',
  delivered: 'rider',
  cancelled: 'system',
};

const STATUS_NOTE_MAP: Record<string, string> = {
  confirmed: 'Order confirmed by store',
  'getting-packed': 'Order is being packed',
  'on-the-way': 'Rider picked up, out for delivery',
  arrived: 'Delivery partner has arrived',
  delivered: 'Order delivered',
  cancelled: 'Order cancelled',
};

export async function updateCustomerOrderStatus(orderId: string, newStatus: string, opts: { actor?: string; note?: string; riderId?: string } = {}): Promise<Record<string, unknown> | { error: string }> {
  const { actor, note, riderId } = opts;
  const order = await orderRepo.findById(orderId);
  if (!order) return { error: 'Order not found' };

  const allowed = VALID_TRANSITIONS[order.status];
  if (!allowed || !allowed.includes(newStatus)) return { error: `Cannot transition from "${order.status}" to "${newStatus}"` };

  const previousStatus = order.status;
  order.status = newStatus as IOrder['status'];
  const baseNote = note || STATUS_NOTE_MAP[newStatus] || '';
  const byStaff = String(actor || '').startsWith('admin');
  order.timeline.push({
    status: newStatus,
    timestamp: new Date(),
    note: byStaff ? `${baseNote ? `${baseNote} ` : ''}(${previousStatus} → ${newStatus})` : baseNote,
    actor: actor || STATUS_ACTOR_MAP[newStatus] || 'system',
  });

  if (riderId) order.riderId = String(riderId);
  if (newStatus === 'delivered') {
    order.deliveredAt = new Date();
    // COD stays cod_pending until the rider cash deposit settles it.
  }
  if (newStatus === 'cancelled') {
    order.cancellationReason = note || 'Order cancelled';
    (order as { cancelledAt?: Date | null }).cancelledAt = new Date();
    (order as { cancellationSource?: string | null }).cancellationSource = byStaff
      ? 'admin'
      : String(actor || '').includes('system')
        ? 'SYSTEM'
        : 'admin';
  }

  await order.save();
  if (newStatus === 'delivered') {
    await fulfillment.consumeInventoryForDeliveredOrder(order);
  }
  if (newStatus === 'cancelled') {
    await fulfillment.onCustomerOrderCancelled(order);
  } else {
    if (['on-the-way', 'arrived', 'delivered'].includes(newStatus)) {
      await fulfillment.closeHhdTicketsOffLive([String(order.orderNumber || '')]);
    }
    notifyOrderStatus(order, newStatus, { actor: actor || STATUS_ACTOR_MAP[newStatus] || 'system' });
  }
  emitOrderStatus(String(order._id), { status: newStatus, orderNumber: order.orderNumber, note: note || '' });
  emitAdminStatusToCustomer(order, newStatus);
  // Manual assignment (admin sets riderId on a status change) must notify the
  // rider on both channels, exactly like auto-assign does.
  if (riderId) {
    void notifyRiderAssigned(String(riderId), String(order._id), {
      orderNum: order.orderNumber,
      deliver: [order.deliveryAddress?.line1, order.deliveryAddress?.city].filter(Boolean).join(', '),
      payout: order.deliveryFee ?? 0,
      time: String(order.etaMinutes ?? 30),
      items: Array.isArray(order.items) ? order.items.length : 0,
    });
  }
  return formatOrderForApp(order.toObject());
}

export async function getActiveOrder(userId: string): Promise<Record<string, unknown> | null> {
  const activeStatuses = ['pending', 'confirmed', 'getting-packed', 'on-the-way', 'arrived'];
  // Unpaid gateway drafts (paymentStatus: pending) must not surface as "active order"
  // on home/header — only settled online/wallet or accepted COD orders.
  const settledPayment = { paymentStatus: { $in: ['paid', 'cod_pending'] as const } };
  const uid = new mongoose.Types.ObjectId(userId);
  let order = await Order.findOne({ userId: uid, status: { $in: activeStatuses }, ...settledPayment })
    .sort({ createdAt: -1 })
    .lean();

  if (!order) {
    const recentCutoff = new Date(Date.now() - 5 * 60 * 1000);
    order = await Order.findOne({
      userId: uid,
      status: { $in: ['cancelled', 'delivered'] },
      updatedAt: { $gte: recentCutoff },
      ...settledPayment,
    })
      .sort({ updatedAt: -1 })
      .lean();
  }
  if (!order) return null;

  await reconcileOrderWithLatestWorldlinePayment(userId, order as unknown as Record<string, unknown>);
  order = await Order.findOne({ _id: order._id, userId: uid }).lean();
  if (!order) return null;

  const paymentMethod = order.paymentMethod as unknown as { methodType?: string } | undefined;
  if (order.status === 'cancelled' && order.paymentStatus === 'failed' && isGatewayPrepayment(paymentMethod?.methodType) && Date.now() - new Date(order.createdAt || 0).getTime() > 60 * 60 * 1000) {
    return null;
  }

  // After Worldline reconcile, an unpaid draft may remain — never expose it as active.
  if (order.paymentStatus !== 'paid' && order.paymentStatus !== 'cod_pending') {
    return null;
  }

  return buildTrackingPayload(order as unknown as Record<string, unknown>);
}

export async function getOrderTracking(userId: string, orderId: string): Promise<Record<string, unknown> | null> {
  if (!mongoose.isValidObjectId(orderId)) return null;
  const uid = new mongoose.Types.ObjectId(userId);
  let order = await Order.findOne({ _id: orderId, userId: uid }).lean();
  if (!order) return null;

  await reconcileOrderWithLatestWorldlinePayment(userId, order as unknown as Record<string, unknown>);
  order = await Order.findOne({ _id: order._id, userId: uid }).lean();
  if (!order) return null;

  return buildTrackingPayload(order as unknown as Record<string, unknown>);
}

/**
 * Real-time tracking payload. Legacy also attached live rider GPS/details (RiderV2/Rider
 * models) and store coordinates from the `merch.Store`/`DarkStore` models — store lookup is
 * ported (store module exists), but rider tracking is deferred: the rider/rider_v2_backend
 * sub-apps are out of scope for this pass, so `deliveryPartner`/`riderLocation` are omitted
 * from the payload until that sub-app is ported.
 */
async function buildTrackingPayload(order: Record<string, unknown>): Promise<Record<string, unknown>> {
  const formatted = formatOrderForApp(order);

  const deliveryAddress = order.deliveryAddress as Record<string, unknown> | undefined;
  formatted.deliveryAddressLine = buildDeliveryAddressString(deliveryAddress);

  if (order.estimatedDelivery) {
    const remaining = Math.max(0, Math.round((new Date(order.estimatedDelivery as string).getTime() - Date.now()) / 60000));
    formatted.deliveryTimeMinutes = remaining;
    formatted.estimatedDelivery = new Date(order.estimatedDelivery as string).toISOString();
  } else {
    formatted.deliveryTimeMinutes = null;
  }

  return fulfillment.attachTrackingDetails(order, await attachMapPoints(order, formatted));
}

/** Drop-off and darkstore pins for the customer tracking map. */
async function attachMapPoints(
  order: Record<string, unknown>,
  formatted: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const deliveryAddress = order.deliveryAddress as { latitude?: number; longitude?: number } | undefined;
  const lat = deliveryAddress?.latitude;
  const lng = deliveryAddress?.longitude;
  if (typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)) {
    formatted.destination = { latitude: lat, longitude: lng };
  }

  const storeId = order.storeId ? String(order.storeId) : '';
  const hubKey = order.offerHubKey ? String(order.offerHubKey) : '';
  const store = storeId && mongoose.isValidObjectId(storeId)
    ? await DarkStore.findById(storeId).select('name location').lean()
    : hubKey
      ? await DarkStore.findOne({ code: hubKey }).select('name location').lean()
      : null;
  const coordinates = store?.location?.coordinates;
  if (Array.isArray(coordinates) && coordinates.length >= 2) {
    const storeLng = Number(coordinates[0]);
    const storeLat = Number(coordinates[1]);
    if (Number.isFinite(storeLat) && Number.isFinite(storeLng)) {
      formatted.storeLocation = {
        latitude: storeLat,
        longitude: storeLng,
        name: store?.name || 'Store',
      };
    }
  }

  return formatted;
}

export async function reorderItems(userId: string, orderId: string): Promise<Record<string, unknown> | { error: string; skipped?: unknown[]; itemsAdded?: number }> {
  const order = await orderRepo.findOneForUserLean(orderId, userId);
  if (!order) return { error: 'Order not found' };
  const items = (order.items as Array<Record<string, unknown>>) || [];
  if (items.length === 0) return { error: 'No items to reorder' };

  const added: Array<{ productId: string; productName: string; quantity: number }> = [];
  const skipped: Array<{ productId: string; productName: string; reason: string }> = [];

  for (const item of items) {
    const productName = (item.productName as string) || 'Item';
    const qty = Math.max(1, Number(item.quantity) || 1);
    const result = await cartService.addItem(userId, { productId: String(item.productId), variantId: (item.variantId as string) || '', quantity: qty });
    if ('error' in result) {
      skipped.push({ productId: String(item.productId || ''), productName, reason: String(result.error) });
      continue;
    }
    added.push({ productId: String(item.productId || ''), productName, quantity: qty });
  }

  if (added.length === 0) {
    const names = skipped.map((s) => s.productName).filter(Boolean).slice(0, 3).join(', ');
    return {
      error: names ? `None of the items from this order are available (${names}${skipped.length > 3 ? '…' : ''}).` : 'None of the items from this order are currently available.',
      skipped,
      itemsAdded: 0,
    };
  }

  return { success: true, itemsAdded: added.length, added, skipped };
}

// ─── Admin (dashboard) order queries ─────────────────────────────────────────
// Unlike listOrders/getOrderById, these are not scoped to a customer. They power
// the admin dashboard's order management screens.

export async function adminListOrders(
  page = 1,
  limit = 20,
  filters: { status?: string; storeId?: string; storeFilter?: unknown; riderId?: string; search?: string; date?: string } = {},
): Promise<{ data: Record<string, unknown>[]; pagination: { page: number; limit: number; total: number; totalPages: number } }> {
  const query: Record<string, unknown> = {};
  if (filters.status) query.status = filters.status;
  if (filters.storeFilter !== undefined) query.storeId = filters.storeFilter;
  else if (filters.storeId) query.storeId = filters.storeId;
  if (filters.riderId) query.riderId = filters.riderId;
  if (filters.search) {
    const rx = new RegExp(filters.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    query.$or = [{ orderNumber: rx }, { 'shippingAddress.contactName': rx }, { 'shippingAddress.contactPhone': rx }];
  }
  if (filters.date) {
    // Interpret date as IST (UTC+5:30)
    const day = filters.date;
    query.createdAt = {
      $gte: new Date(`${day}T00:00:00+05:30`),
      $lte: new Date(`${day}T23:59:59.999+05:30`),
    };
  }
  const skip = (Math.max(1, page) - 1) * limit;
  const [orders, total] = await Promise.all([
    Order.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Order.countDocuments(query),
  ]);

  // Enrich with customer name and phone
  const userIds = [...new Set(orders.map((o) => String(o.userId)).filter(Boolean))];
  const users = userIds.length
    ? await CustomerUser.find({ _id: { $in: userIds.map((id) => new mongoose.Types.ObjectId(id)) } })
        .select('name phoneNumber savedCheckoutContact')
        .lean()
    : [];
  const userMap = new Map(users.map((u) => [String(u._id), u as { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } }]));
  const assignees = await assigneeFields(orders);

  const enriched = orders.map((o) => {
    const u = userMap.get(String(o.userId));
    return {
      ...formatOrderForApp(o as unknown as Record<string, unknown>),
      customer_name: u?.name || u?.savedCheckoutContact?.fullName || '',
      customer_phone: u?.phoneNumber || u?.savedCheckoutContact?.phone || '',
      ...assignees(o),
    };
  });

  return {
    data: enriched,
    pagination: { page: Math.max(1, page), limit, total, totalPages: Math.ceil(total / limit) || 1 },
  };
}

export interface PickTicketSummary {
  status: string;
  pickerName: string | null;
  assignedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  units: number;
  scannedUnits: number;
}

/** Handheld pick progress (`hhd_orders` + `hhd_items`), keyed by order number. */
async function pickTicketsByOrderNumber(orderNumbers: string[]): Promise<Map<string, PickTicketSummary>> {
  const ids = [...new Set(orderNumbers.filter(Boolean))];
  if (!ids.length) return new Map();
  const tickets = await HHDOrder.find({ orderId: { $in: ids } })
    .select('orderId userId status assignedAt startedAt completedAt unitCount itemCount')
    .lean();
  if (!tickets.length) return new Map();
  const [users, scanned] = await Promise.all([
    HHDUser.find({ _id: { $in: tickets.map((t) => t.userId).filter(Boolean) } }).select('name').lean(),
    HHDItem.aggregate<{ _id: string; units: number; scanned: number }>([
      { $match: { orderId: { $in: tickets.map((t) => t.orderId) } } },
      { $group: { _id: '$orderId', units: { $sum: '$quantity' }, scanned: { $sum: { $min: ['$scannedQuantity', '$quantity'] } } } },
    ]),
  ]);
  const nameById = new Map(users.map((u) => [String(u._id), String((u as { name?: string }).name || '')]));
  const scannedById = new Map(scanned.map((s) => [String(s._id), s]));
  return new Map(
    tickets.map((t) => {
      const lines = scannedById.get(String(t.orderId));
      return [String(t.orderId), {
        status: String(t.status),
        pickerName: t.userId ? nameById.get(String(t.userId)) || null : null,
        assignedAt: t.assignedAt ?? null,
        startedAt: t.startedAt ?? null,
        completedAt: t.completedAt ?? null,
        units: lines?.units ?? Number(t.unitCount ?? t.itemCount ?? 0),
        scannedUnits: lines?.scanned ?? 0,
      }];
    }),
  );
}

async function storeCodesById(storeIds: unknown[]): Promise<Map<string, string>> {
  const ids = [...new Set(storeIds.filter(Boolean).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) return new Map();
  const stores = await DarkStore.find({ _id: { $in: ids } }).select('code name').lean();
  return new Map(stores.map((s) => [String(s._id), String((s as { code?: string; name?: string }).code || (s as { name?: string }).name || '')]));
}

/** Rider names for `orders.pickerId` (the rider app account). */
async function riderNamesById(riderIds: unknown[]): Promise<Map<string, string>> {
  const ids = [...new Set(riderIds.filter(Boolean).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) return new Map();
  const riders = await PickerUser.find({ _id: { $in: ids } }).select('name').lean();
  return new Map(riders.map((r) => [String(r._id), String((r as { name?: string }).name || '')]));
}

type OpsOrderRef = { orderNumber?: unknown; pickerId?: unknown; storeId?: unknown };

async function assigneeFields(orders: OpsOrderRef[]) {
  const [tickets, riders, stores] = await Promise.all([
    pickTicketsByOrderNumber(orders.map((o) => String(o.orderNumber || ''))),
    riderNamesById(orders.map((o) => o.pickerId)),
    storeCodesById(orders.map((o) => o.storeId)),
  ]);
  return (o: OpsOrderRef): Record<string, unknown> => {
    const ticket = tickets.get(String(o.orderNumber || ''));
    const riderName = o.pickerId ? riders.get(String(o.pickerId)) : undefined;
    const storeCode = o.storeId ? stores.get(String(o.storeId)) : undefined;
    return {
      ...(ticket ? { pickTicket: ticket } : {}),
      ...(ticket?.pickerName ? { pickerAssignment: { pickerName: ticket.pickerName } } : {}),
      ...(riderName ? { rider_name: riderName } : {}),
      ...(storeCode ? { store_code: storeCode } : {}),
    };
  };
}

export async function adminGetOrderById(orderId: string): Promise<Record<string, unknown> | null> {
  const filter = orderRepo.orderFilter(orderId);
  const order = await Order.findOne(filter).lean();
  if (!order) return null;
  const worldlinePayment = await WorldlinePayment.findOne({ orderId: order._id, purpose: { $ne: 'wallet_topup' } })
    .sort({ createdAt: -1 })
    .lean();
  const user = order.userId
    ? await CustomerUser.findById(order.userId)
        .select('name phoneNumber savedCheckoutContact')
        .lean() as { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } } | null
    : null;
  const assignees = await assigneeFields([order]);
  return {
    ...formatOrderForApp({ ...order, _worldlinePayment: worldlinePayment || null } as unknown as Record<string, unknown>),
    customer_name: user?.name || user?.savedCheckoutContact?.fullName || '',
    customer_phone: user?.phoneNumber || user?.savedCheckoutContact?.phone || '',
    ...assignees(order),
  };
}

export async function adminAddOrderNote(orderId: string, note: string, visibility: string): Promise<Array<Record<string, unknown>> | null> {
  const filter = orderRepo.orderFilter(orderId);
  const order = await Order.findOne(filter);
  if (!order) return null;
  order.timeline.push({
    status: order.status,
    timestamp: new Date(),
    note: `[${visibility}] ${note}`,
    actor: 'admin',
  });
  await order.save();
  return adminGetOrderLogs(orderId);
}

const CONTACT_TEMPLATES: Record<string, (orderNumber: string) => { title: string; body: string }> = {
  'Delay apology': (n) => ({ title: `Order ${n} is running late`, body: "Sorry for the delay — we're working to get your order to you as quickly as possible." }),
  'Missing item': (n) => ({ title: `An item in order ${n} is unavailable`, body: 'One or more items could not be packed. Any amount for missing items will be refunded.' }),
  'Substitution approval': (n) => ({ title: `Substitution for order ${n}`, body: 'An item is out of stock. Open the app to review the suggested substitute.' }),
  'Delivery confirmation': (n) => ({ title: `Order ${n}`, body: 'Please confirm you are available to receive your delivery.' }),
};

export async function adminContactCustomer(
  orderId: string,
  input: { channel: string; template: string; message?: string },
  actorName: string,
): Promise<{ channel: string; phone: string; devicesReached: number; logs: Array<Record<string, unknown>> | null } | null> {
  const order = await Order.findOne(orderRepo.orderFilter(orderId));
  if (!order) return null;
  const orderNumber = order.orderNumber || String(order._id);
  const preset = CONTACT_TEMPLATES[input.template]?.(orderNumber);
  const message = (input.message || '').trim();
  const title = preset?.title || `Update on order ${orderNumber}`;
  const body = message || preset?.body || '';
  if (!body) throw AppError.badRequest('Enter a message for the customer');

  let devicesReached = 0;
  if (input.channel === 'Push notification') {
    devicesReached = await fulfillment.sendCustomerOrderMessage(order, title, body, `order:${order._id}:ops-message:${Date.now()}`);
  }

  const customer = (await CustomerUser.findById(order.userId).select('phoneNumber').lean()) as { phoneNumber?: string } | null;
  const phone = String(order.customerPhone || customer?.phoneNumber || '');
  order.timeline.push({
    status: order.status,
    timestamp: new Date(),
    note: `Customer contacted via ${input.channel} (${input.template})${message ? ` — ${message}` : ''}${input.channel === 'Push notification' ? ` · ${devicesReached} device(s) reached` : ''}`,
    actor: actorName,
  });
  await order.save();
  return { channel: input.channel, phone, devicesReached, logs: await adminGetOrderLogs(orderId) };
}

export async function adminGetOrderLogs(orderId: string): Promise<Array<Record<string, unknown>> | null> {
  const filter = orderRepo.orderFilter(orderId);
  const order = await Order.findOne(filter).select('timeline orderNumber').lean();
  if (!order) return null;
  const timeline = (order.timeline as Array<Record<string, unknown>>) || [];
  return timeline.map((e) => ({
    status: e.status,
    timestamp: e.timestamp,
    note: e.note || '',
    actor: e.actor || 'system',
  }));
}
