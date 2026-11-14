import { WorldlinePayment } from './worldline-payment.model';
import { Order } from '../orders/order.model';
import { releaseOrderFulfillment, voidUnpaidOnlineOrder } from '../orders/orders.service';
import { reconcileStoreReservations } from '../orders/fulfillment.service';
import { matchOrderPayment } from '../orders/order-pricing-guard';
import { logger } from '../../utils/logger';
import { withJobLock } from '../../utils/job-lock';
import { inquiryDeclineIsDefinitive, mapStatus } from './worldline.crypto';
import { resolveWorldlineInquiry } from './worldline-refund.service';
import { alertAndRefundPaidCancelledOrder, isEnabled, maybeCreditWalletForSuccessfulPayment, maybeSettleFloatCashForSuccessfulPayment } from './worldline.service';
import { markOrderPaidAtomically } from '../orders/mark-order-paid';
import { notifyOps } from '../admin-inbox/admin-inbox.service';

/**
 * Ported from legacy `customer-backend/jobs/worldlineReconciliationJob.js`. Sweeps stale
 * non-terminal WorldlinePayment attempts and votes/times them out. Scheduled in-process by
 * `startWorldlineReconciliation` (see server.ts).
 */
export async function runOnce(): Promise<void> {
  if (!isEnabled()) return;

  const staleAfterMinutes = parseInt(process.env.WORLDLINE_RECONCILE_STALE_MINUTES || '15', 10);
  const cutoff = new Date(Date.now() - staleAfterMinutes * 60 * 1000);

  try {
    const openCandidates = await WorldlinePayment.find({
      status: { $in: ['created', 'initiated', 'pending', 'unknown'] },
      updatedAt: { $lte: cutoff },
    })
      .sort({ updatedAt: 1 })
      .limit(80)
      .lean();

    // Re-check client_abort / local declines — a capture may have landed after abort.
    const abortCandidates = await WorldlinePayment.find({
      status: { $in: ['cancelled', 'failed'] },
      verificationSource: { $in: ['client_abort', 'reconciliation'] },
      updatedAt: { $gte: new Date(Date.now() - 72 * 60 * 60 * 1000), $lte: cutoff },
    })
      .sort({ updatedAt: 1 })
      .limit(40)
      .lean();

    const candidates = [...openCandidates, ...abortCandidates];
    if (candidates.length === 0) return;

    for (const p of candidates) {
      const createdAt = new Date((p as unknown as { createdAt?: Date }).createdAt || (p as unknown as { updatedAt: Date }).updatedAt).getTime();
      const isExtremelyStale = Date.now() - createdAt > 24 * 60 * 60 * 1000;
      const lastInquiryAt = (p as unknown as { lastInquiryAt?: Date | null }).lastInquiryAt;
      const inquiredRecently = lastInquiryAt && Date.now() - new Date(lastInquiryAt).getTime() < staleAfterMinutes * 60 * 1000;
      if (inquiredRecently && !isExtremelyStale) continue;

      const sessionExpired = p.sessionExpiresAt && new Date(p.sessionExpiresAt).getTime() < Date.now();
      const abandonedBeforeGateway = (p.status === 'created' || p.status === 'initiated') && sessionExpired;
      const resolved = p.txnId
        ? await resolveWorldlineInquiry({
            txnId: p.txnId,
            amountInr: Number(p.amountInr) || 0,
            at: new Date(createdAt),
            deviceId: (p as { deviceId?: string }).deviceId,
          })
        : null;
      const inquiry = resolved?.inquiry ?? null;
      const mapped = inquiry ? mapStatus(inquiry.statusCode) : null;
      const definitiveDecline =
        !!inquiry &&
        (mapped === 'failed' || mapped === 'cancelled') &&
        inquiryDeclineIsDefinitive(inquiry.statusCode, inquiry.statusMessage);
      // Not-found / bad-date replies are not declines. Leave the order open.
      const gatewayUnanswered =
        !inquiry ||
        mapped === 'pending' ||
        mapped === 'unknown' ||
        ((mapped === 'failed' || mapped === 'cancelled') && !definitiveDecline);

      if (isExtremelyStale && gatewayUnanswered && !abandonedBeforeGateway && p.verificationError !== 'amount_mismatch') {
        await notifyOps({
          eventType: mapped === 'pending' ? 'PAYMENT_PENDING' : 'PAYMENT_GATEWAY_FAILURE',
          sourceService: 'worldline',
          entityId: String(p._id),
          orderId: String(p.orderId),
          amount: Number(p.amountInr) || 0,
          status: mapped || 'unknown',
          metadata: { txnId: p.txnId || '', reason: inquiry ? 'still_pending_after_24h' : 'gateway_unreachable' },
        }).catch((err) => logger.warn('[worldlineReconciliationJob] ops alert failed', { error: (err as Error)?.message }));
        await WorldlinePayment.updateOne(
          { _id: p._id },
          { $set: { lastInquiryAt: new Date(), verificationSource: 'reconciliation', statusMessage: inquiry ? 'Still pending at the bank after 24h' : 'Gateway could not be reached after 24h' } },
        );
        continue;
      }

      let nextStatus: 'unknown' | 'pending' | 'failed' | 'cancelled' | 'success' = 'unknown';
      let statusMessage = 'Reconciliation: awaiting gateway status';
      if (mapped === 'success') {
        nextStatus = 'success';
        statusMessage = inquiry?.statusMessage || 'Captured';
      } else if ((mapped === 'failed' || mapped === 'cancelled') && definitiveDecline) {
        nextStatus = mapped;
        statusMessage = inquiry?.statusMessage || 'Payment was not captured';
      } else if (mapped === 'pending') {
        nextStatus = 'pending';
        statusMessage = inquiry?.statusMessage || 'Payment is still pending at the bank';
      } else if (abandonedBeforeGateway && gatewayUnanswered) {
        // Session expired and Worldline did not confirm a capture OR a decline.
        // Keep pending so a late bank debit can still settle — never void on silence.
        nextStatus = 'pending';
        statusMessage = 'Payment session expired; still verifying with the bank';
      }

      if (nextStatus === 'success' && inquiry?.amount != null && Math.abs(inquiry.amount - (Number(p.amountInr) || 0)) > 0.05) {
        nextStatus = 'unknown';
        statusMessage = 'Gateway amount does not match the payment';
        await WorldlinePayment.updateOne(
          { _id: p._id, status: p.status },
          { $set: { status: 'unknown', statusMessage, verificationError: 'amount_mismatch', verificationSource: 'reconciliation', lastInquiryAt: new Date() } },
        );
        await notifyOps({
          eventType: 'PAYMENT_AMOUNT_MISMATCH',
          sourceService: 'worldline',
          entityId: String(p._id),
          orderId: String(p.orderId),
          amount: Number(p.amountInr) || 0,
          status: 'unknown',
          metadata: { txnId: p.txnId || '', gatewayAmount: inquiry?.amount },
        }).catch((err) => logger.warn('[worldlineReconciliationJob] amount mismatch alert failed', { error: (err as Error)?.message }));
        logger.error('[worldlineReconciliationJob] gateway amount mismatch left unresolved', { orderId: String(p.orderId), txnId: p.txnId });
        continue;
      }

      if (nextStatus === 'unknown') {
        await WorldlinePayment.updateOne({ _id: p._id }, { $set: { lastInquiryAt: new Date(), verificationSource: 'reconciliation' } });
        continue;
      }

      await WorldlinePayment.updateOne(
        { _id: p._id, status: p.status },
        {
          $set: {
            status: nextStatus,
            statusCode: inquiry?.statusCode || '',
            statusMessage,
            verificationSource: 'reconciliation',
            verificationError: nextStatus === 'success' ? 'none' : p.verificationError || 'none',
            lastInquiryAt: new Date(),
          },
        },
      );

      if (nextStatus === 'success') {
        await settleCapturedPayment(p, statusMessage);
        continue;
      }

      const latestAttempt = await WorldlinePayment.findOne({ orderId: p.orderId }).sort({ attemptNo: -1 });
      if (!latestAttempt || String(latestAttempt._id) !== String(p._id)) continue;
      if (nextStatus === 'failed' || nextStatus === 'cancelled') {
        await failUnpaidOrder(p, statusMessage);
      }
    }

    logger.info('[worldlineReconciliationJob] resolved stale payments', { count: candidates.length, staleAfterMinutes });
  } catch (err) {
    logger.error('[worldlineReconciliationJob] run failed', { error: (err as Error)?.message });
  }
}

/**
 * Unpaid gateway orders that never got a payment row (tab closed before the session opened).
 * Voiding restores any partial wallet debit and the cart.
 */
export async function voidAbandonedUnpaidOrders(): Promise<void> {
  const ttlMinutes = parseInt(process.env.PENDING_PAYMENT_TTL_MINUTES || '30', 10);
  const cutoff = new Date(Date.now() - ttlMinutes * 60 * 1000);
  try {
    const orders = await Order.find({
      status: 'pending',
      paymentStatus: { $ne: 'paid' },
      fulfillmentReleased: false,
      'paymentMethod.methodType': { $in: ['card', 'upi', 'digital'] },
      createdAt: { $lte: cutoff },
    })
      .select('_id userId')
      .sort({ createdAt: 1 })
      .limit(100)
      .lean();

    for (const o of orders) {
      const hasAttempt = await WorldlinePayment.exists({ orderId: o._id });
      if (hasAttempt) continue;
      try {
        await voidUnpaidOnlineOrder(String(o.userId), String(o._id), 'Payment was not completed in time', 'timeout');
      } catch (e) {
        logger.warn('[worldlineReconciliationJob] abandoned order void failed', { orderId: String(o._id), error: (e as Error)?.message });
      }
    }
  } catch (err) {
    logger.error('[worldlineReconciliationJob] abandoned order sweep failed', { error: (err as Error)?.message });
  }
}

async function settleCapturedPayment(
  payment: { _id: unknown; orderId: unknown; userId: unknown; txnId?: string; amountInr?: number; purpose?: string; standaloneCheckout?: boolean },
  statusMessage: string,
): Promise<void> {
  const fresh = await WorldlinePayment.findById(payment._id);
  if (!fresh || fresh.status !== 'success') return;

  if (fresh.purpose === 'wallet_topup') {
    await maybeCreditWalletForSuccessfulPayment(fresh);
    return;
  }
  if (fresh.purpose === 'float_cash') {
    await maybeSettleFloatCashForSuccessfulPayment(fresh);
    return;
  }
  if (fresh.standaloneCheckout) return;

  const order = await Order.findById(payment.orderId);
  if (!order) return;
  if (order.status === 'cancelled') {
    await alertAndRefundPaidCancelledOrder(order, String(fresh.txnId || ''), Number(fresh.amountInr) || 0);
    return;
  }

  const charged = Number(fresh.amountInr) || 0;
  const mismatch = matchOrderPayment(order, charged);
  if (mismatch) {
    await WorldlinePayment.updateOne(
      { _id: fresh._id },
      { $set: { status: 'unknown', verificationError: 'amount_mismatch', statusMessage: mismatch.error || statusMessage } },
    );
    await notifyOps({
      eventType: 'PAYMENT_AMOUNT_MISMATCH',
      sourceService: 'worldline',
      entityId: String(fresh._id),
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      amount: charged,
      status: 'unknown',
      metadata: { txnId: fresh.txnId || '' },
    }).catch((err) => logger.warn('[worldlineReconciliationJob] amount mismatch alert failed', { error: (err as Error)?.message }));
    logger.error('[worldlineReconciliationJob] captured amount does not match the order', { orderId: String(order._id), txnId: fresh.txnId });
    return;
  }

  const paidOutcome = await markOrderPaidAtomically(String(order._id), fresh as unknown as Record<string, unknown>);
  if (paidOutcome === 'cancelled') {
    const freshOrder = await Order.findById(order._id);
    if (freshOrder) {
      await alertAndRefundPaidCancelledOrder(freshOrder, String(fresh.txnId || ''), Number(fresh.amountInr) || 0);
    }
    return;
  }
  if (paidOutcome !== 'paid' && paidOutcome !== 'already_paid') return;
  try {
    await releaseOrderFulfillment(String(order._id));
  } catch (err) {
    logger.warn('[worldlineReconciliationJob] releaseOrderFulfillment failed', { orderId: String(order._id), error: (err as Error)?.message });
  }
}

async function failUnpaidOrder(payment: { orderId: unknown }, statusMessage: string): Promise<void> {
  const orderForGuard = await Order.findById(payment.orderId).select('paymentMethod userId fulfillmentReleased paymentStatus').lean();
  const methodType = (orderForGuard as unknown as { paymentMethod?: { methodType?: string } } | null)?.paymentMethod?.methodType;
  if (orderForGuard && methodType !== 'card' && methodType !== 'upi' && methodType !== 'digital') {
    logger.warn('[worldlineReconciliationJob] skipped non-gateway order with payment row', { orderId: String(payment.orderId), methodType });
    return;
  }
  const oRec = orderForGuard as unknown as { _id: unknown; userId: unknown; fulfillmentReleased?: boolean; paymentStatus?: string } | null;
  if (oRec && oRec.fulfillmentReleased === false && oRec.paymentStatus !== 'paid') {
    try {
      await voidUnpaidOnlineOrder(String(oRec.userId), String(oRec._id), statusMessage || 'Payment timed out', 'timeout');
    } catch (e) {
      logger.warn('[worldlineReconciliationJob] voidUnpaidOnlineOrder failed', { orderId: String(payment.orderId), error: (e as Error)?.message });
    }
  } else if (oRec && oRec.paymentStatus !== 'paid') {
    await Order.updateOne({ _id: payment.orderId }, { $set: { paymentStatus: 'failed' } });
  }
}

const SWEEP_INTERVAL_MS = parseInt(process.env.WORLDLINE_RECONCILE_INTERVAL_MS || '300000', 10);
let timer: NodeJS.Timeout | null = null;
let running = false;

export function startWorldlineReconciliation(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    withJobLock('worldline-reconciliation', SWEEP_INTERVAL_MS, () =>
      Promise.all([runOnce(), voidAbandonedUnpaidOrders(), reconcileStoreReservations()]).then(() => undefined),
    )
      .catch((err) => logger.error('[worldlineReconciliationJob] tick failed', { error: (err as Error)?.message }))
      .finally(() => {
        running = false;
      });
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
  logger.info(`[worldlineReconciliationJob] started — every ${SWEEP_INTERVAL_MS / 1000}s`);
}

export function stopWorldlineReconciliation(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
