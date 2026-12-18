import mongoose from 'mongoose';
import { Order, type IOrder, type RiderCancelReason } from './order.model';
import { PickerActionLog, PickerUser } from '../picker/picker.models';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { emitOrderStatus } from '../../services/realtime.service';
import { onCustomerOrderCancelled } from './fulfillment.service';
import { settleUndeliveredCancellationRefund } from './cancellation.service';
import { overdueAcceptedOrderFilter } from './delivery-window';

const ACTIVE_HOLD_STAGES = ['accepted', 'at_store', 'picked_up'] as const;

export const DELIVERY_WINDOW_CANCEL_REASON = 'Not delivered within 2 hours of rider acceptance';

export interface CancelHeldDeliveryResult {
  id: string;
  riderStage: string;
  status: string;
  updatedAt: string;
  alreadyCancelled: boolean;
  cancellation: { reason: string | null; note: string | null; reassigned: false };
}

function reasonText(source: 'rider' | 'expiry', reason?: RiderCancelReason, note?: string): string {
  if (source === 'expiry') return DELIVERY_WINDOW_CANCEL_REASON;
  const base = `Cancelled by the rider (${reason || 'other'})`;
  return note?.trim() ? `${base}: ${note.trim()}` : base;
}

function customerNote(source: 'rider' | 'expiry', orderNumber: string): string {
  const num = orderNumber || 'your order';
  if (source === 'expiry') {
    return `Order ${num} was cancelled because the rider did not complete delivery within 2 hours. Any amount you paid, including delivery charges, will be refunded.`;
  }
  return `Order ${num} was cancelled by the delivery partner before delivery. Any amount you paid, including delivery charges, will be refunded.`;
}

function resultFrom(order: { _id?: unknown; status?: string; riderStage?: string | null; updatedAt?: Date | string }, alreadyCancelled: boolean, reason: string | null, note: string | null): CancelHeldDeliveryResult {
  const updated = order.updatedAt ? new Date(order.updatedAt) : new Date();
  return {
    id: String(order._id),
    riderStage: alreadyCancelled ? 'cancelled' : String(order.riderStage || 'cancelled'),
    status: String(order.status || 'cancelled'),
    updatedAt: Number.isNaN(updated.getTime()) ? new Date().toISOString() : updated.toISOString(),
    alreadyCancelled,
    cancellation: { reason, note, reassigned: false },
  };
}

/**
 * Cancels a rider-held order that has not been delivered.
 *
 * Used only for the 2-hour delivery-window expiry sweeper. Voluntary rider
 * cancel must go through `releaseRiderHoldAndReoffer` in picker.order.service
 * so the customer order stays live and is rebroadcast to other hub riders.
 */
export async function cancelUndeliveredRiderOrder(input: {
  orderId: string;
  source: 'rider' | 'expiry';
  riderId?: string | null;
  reason?: RiderCancelReason;
  note?: string;
  now?: Date;
}): Promise<CancelHeldDeliveryResult> {
  const now = input.now ?? new Date();
  const orderId = String(input.orderId || '');
  if (!mongoose.isValidObjectId(orderId)) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');

  // Defense in depth: rider-initiated cancel must never cancel the customer order.
  if (input.source === 'rider') {
    throw new AppError(
      'Rider cancel must release and reoffer the order; it cannot cancel the customer order.',
      409,
      'RIDER_CANCEL_MUST_REOFFER',
    );
  }

  const riderId = input.riderId && mongoose.isValidObjectId(input.riderId) ? input.riderId : null;

  const claim: Record<string, unknown> = {
    _id: new mongoose.Types.ObjectId(orderId),
    riderStage: { $in: [...ACTIVE_HOLD_STAGES] },
    status: { $nin: ['delivered', 'cancelled'] },
    deliveryType: { $ne: 'bulk' },
  };
  if (input.source === 'rider') claim.pickerId = new mongoose.Types.ObjectId(riderId as string);
  if (input.source === 'expiry') Object.assign(claim, overdueTimeClause(now));

  const text = reasonText(input.source, input.reason, input.note);
  const riderObjectId = riderId ? new mongoose.Types.ObjectId(riderId) : null;
  const update = {
    $set: {
      status: 'cancelled',
      cancellationReason: text,
      cancellationSource: input.source === 'expiry' ? 'SYSTEM' : 'rider',
      cancelledAt: now,
      pickerId: null,
      riderId: null,
      riderStage: 'cancelled',
      offerExpiresAt: null,
      riderCancellationReason: input.source === 'rider' ? input.reason || 'other' : null,
      riderCancellationNote: input.source === 'expiry' ? 'delivery_window_expired' : input.note || '',
      riderCancelledAt: now,
      cancelledByRiderId: riderObjectId,
    },
    $push: {
      timeline: {
        status: 'cancelled',
        timestamp: now,
        actor: input.source === 'expiry' ? 'system' : 'rider',
        note: text,
      },
    },
  };

  const claimed = (await Order.findOneAndUpdate(claim, update, { new: false })) as IOrder | null;
  if (!claimed) return resolveUnclaimed(orderId, input.source, riderId, text, input.note || null);

  const heldBy = claimed.pickerId ? String(claimed.pickerId) : riderId;
  if (heldBy && mongoose.isValidObjectId(heldBy)) {
    await PickerUser.updateOne(
      { _id: new mongoose.Types.ObjectId(heldBy), activeOrderId: String(claimed._id) },
      { $set: { activeOrderId: null } },
    );
  }

  // Delivery was not completed, so the rider is not paid and no incentive is credited.
  try {
    await settleUndeliveredCancellationRefund(String(claimed._id), text);
  } catch (err) {
    logger.error('[rider-cancel] refund settlement failed', {
      orderId,
      error: (err as Error).message,
    });
  }

  const note = customerNote(input.source, String(claimed.orderNumber || ''));
  try {
    await onCustomerOrderCancelled(claimed, {
      riderCause: input.source === 'expiry' ? 'expiry' : 'rider',
      customerNote: note,
      actor: input.source === 'expiry' ? 'system' : 'rider',
    });
  } catch (err) {
    logger.error('[rider-cancel] cancellation side effects failed', {
      orderId,
      error: (err as Error).message,
    });
  }

  if (heldBy) {
    Promise.resolve(
      PickerActionLog.create({
        userId: new mongoose.Types.ObjectId(heldBy),
        action: 'ORDER_CANCELLED',
        entityType: 'order',
        entityId: String(claimed._id),
        details: {
          orderNumber: claimed.orderNumber,
          stage: claimed.riderStage,
          source: input.source,
          reason: input.reason || null,
          note: input.note || '',
        },
      }),
    ).catch(() => undefined);
  }

  emitOrderStatus(orderId, {
    status: 'cancelled',
    riderStage: 'cancelled',
    orderNumber: claimed.orderNumber,
    cause: input.source,
    note: text,
  });

  const { considerTipReversal } = await import('../rider-earnings/tip.service');
  await considerTipReversal(String(claimed._id), 'Delivery was cancelled before it could be completed');

  return resultFrom(
    { _id: claimed._id, status: 'cancelled', riderStage: 'cancelled', updatedAt: now },
    false,
    input.reason || (input.source === 'expiry' ? 'delivery_window_expired' : null),
    input.note || null,
  );
}

/** Time predicates only, so they can be merged into a claim that already has other keys. */
function overdueTimeClause(now: Date): Record<string, unknown> {
  const filter = overdueAcceptedOrderFilter(now);
  return { $or: filter.$or };
}

async function resolveUnclaimed(
  orderId: string,
  source: 'rider' | 'expiry',
  riderId: string | null,
  text: string,
  note: string | null,
): Promise<CancelHeldDeliveryResult> {
  const current = (await Order.findById(orderId)
    .select('status riderStage cancelledByRiderId updatedAt orderNumber pickerId deliveryType')
    .lean()) as {
    _id: unknown;
    status?: string;
    riderStage?: string | null;
    cancelledByRiderId?: unknown;
    updatedAt?: Date;
    pickerId?: unknown;
    deliveryType?: string;
  } | null;
  if (!current) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');

  if (current.status === 'cancelled' || current.riderStage === 'cancelled') {
    // Assignment is cleared on cancel, so a retry from the rider who held it
    // (or a sweep that lost the race) is success. A different rider still holding
    // a live copy cannot cancel it.
    if (source === 'rider' && current.pickerId && String(current.pickerId) !== riderId) {
      throw new AppError('This order is not assigned to you.', 403, 'NOT_ASSIGNED_TO_RIDER');
    }
    return resultFrom(current, true, text, note);
  }

  if (source === 'expiry') {
    return resultFrom(current, false, text, note);
  }

  if (current.status === 'delivered' || current.riderStage === 'delivered') {
    throw new AppError('A delivered order cannot be cancelled. Please contact support.', 409, 'CANCELLATION_NOT_ALLOWED');
  }
  if (current.deliveryType === 'bulk') {
    throw new AppError('Bulk orders cannot be cancelled from this action.', 409, 'CANCELLATION_NOT_ALLOWED');
  }
  if (!current.pickerId || String(current.pickerId) !== riderId) {
    throw new AppError('This order is not assigned to you.', 403, 'NOT_ASSIGNED_TO_RIDER');
  }
  throw new AppError(`Cannot cancel from stage "${current.riderStage || 'unknown'}".`, 409, 'CANCELLATION_NOT_ALLOWED');
}

/**
 * Cancels every standard order whose rider acceptance window has elapsed.
 * Safe to run from the scheduler and from a rider request: the claim is conditional,
 * so a delivery that completes in the same moment is left delivered.
 */
export async function expireOverdueAcceptedOrders(opts?: {
  pickerId?: string;
  now?: Date;
  limit?: number;
}): Promise<number> {
  const now = opts?.now ?? new Date();
  const limit = Math.min(100, Math.max(1, opts?.limit ?? 50));
  try {
    const filter: Record<string, unknown> = { ...overdueAcceptedOrderFilter(now) };
    if (opts?.pickerId && mongoose.isValidObjectId(opts.pickerId)) {
      filter.pickerId = new mongoose.Types.ObjectId(opts.pickerId);
    }
    const rows = (await Order.find(filter)
      .select('_id pickerId')
      .limit(limit)
      .lean()) as Array<{ _id: unknown; pickerId?: unknown }>;
    let cancelled = 0;
    for (const row of rows) {
      try {
        const result = await cancelUndeliveredRiderOrder({
          orderId: String(row._id),
          source: 'expiry',
          riderId: row.pickerId ? String(row.pickerId) : null,
          now,
        });
        if (!result.alreadyCancelled && result.status === 'cancelled') cancelled += 1;
      } catch (err) {
        logger.error('[rider-expiry] could not cancel overdue order', {
          orderId: String(row._id),
          error: (err as Error).message,
        });
      }
    }
    return cancelled;
  } catch (err) {
    logger.error('[rider-expiry] sweep failed', { error: (err as Error).message });
    return 0;
  }
}

/** Retries prepaid/wallet settlement for cancellations whose refund write did not finish. */
export async function retryUndeliveredRefunds(limit = 20): Promise<number> {
  try {
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const rows = (await Order.find({
      status: 'cancelled',
      paymentStatus: 'paid',
      riderCancelledAt: { $gte: since },
      $and: [
        { $or: [{ refundStatus: 'none' }, { refundStatus: null }, { refundStatus: { $exists: false } }] },
        {
          $or: [
            { cancellationReason: DELIVERY_WINDOW_CANCEL_REASON },
            { cancellationReason: /^Cancelled by the rider \(/ },
          ],
        },
      ],
    })
      .select('_id cancellationReason')
      .limit(limit)
      .lean()) as Array<{ _id: unknown; cancellationReason?: string }>;
    let settled = 0;
    for (const row of rows) {
      try {
        const outcome = await settleUndeliveredCancellationRefund(String(row._id), String(row.cancellationReason || DELIVERY_WINDOW_CANCEL_REASON));
        if (outcome.refunded) settled += 1;
      } catch (err) {
        logger.error('[rider-cancel] refund retry failed', { orderId: String(row._id), error: (err as Error).message });
      }
    }
    return settled;
  } catch (err) {
    logger.error('[rider-cancel] refund retry sweep failed', { error: (err as Error).message });
    return 0;
  }
}
