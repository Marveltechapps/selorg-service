import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import {
  HHDAssignOrder,
  HHDBag,
  HHDItem,
  HHDOrder,
  HHDPhoto,
  HHDScannedItem,
  HHDUser,
  IHHDOrder,
} from './hhd.models';
import { ORDER_STATUS, OrderStatus } from './hhd.constants';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import * as fulfillment from '../orders/fulfillment.service';
import { Order } from '../orders/order.model';
import { PickerShiftAssignment, PickerUser } from '../picker/picker.models';
import { hsdBusinessDayClause, isHhdUserOnShift, isHsdBusinessDayTicket } from './hhd.shift-assign';
import { emitHhdAssignmentEvent } from './hhd.notification.service';
import { isAppReviewHhdUser } from './hhd.review-access';

export function effectiveHubKey(raw?: string | null): string {
  const v = String(raw || '').trim();
  return v || DEFAULT_HUB_KEY;
}

export function hubsMatch(a?: string | null, b?: string | null): boolean {
  return effectiveHubKey(a).toLowerCase() === effectiveHubKey(b).toLowerCase();
}

export async function resolveOperatorHub(userId: string): Promise<string> {
  const picker = (await PickerUser.findOne({ hhdUserId: userId }).select('currentLocationId').lean()) as {
    _id: mongoose.Types.ObjectId;
    currentLocationId?: string | null;
  } | null;
  if (picker) {
    const assignment = (await PickerShiftAssignment.findOne({ userId: picker._id, status: 'STARTED' })
      .select('warehouseKey')
      .lean()) as { warehouseKey?: string | null } | null;
    const fromShift = String(assignment?.warehouseKey || '').trim();
    if (fromShift) return effectiveHubKey(fromShift);
    const fromLocation = String((picker as { currentLocationId?: string }).currentLocationId || '').trim();
    if (fromLocation) return effectiveHubKey(fromLocation);
  }
  const user = await HHDUser.findById(userId).select('warehouse darkstore').lean();
  return effectiveHubKey((user?.warehouse || user?.darkstore || null) as string | null);
}

function unassignedPendingFilter(hubKey: string): Record<string, unknown> {
  const hubClause: Record<string, unknown>[] = [{ hubKey }];
  if (hubKey === DEFAULT_HUB_KEY) {
    hubClause.push({ hubKey: null }, { hubKey: { $exists: false } }, { hubKey: '' });
  }
  return {
    status: ORDER_STATUS.PENDING,
    // Pickers only see tickets for the current business day.
    ...hsdBusinessDayClause(),
    $and: [
      { $or: [{ userId: null }, { userId: { $exists: false } }] },
      { $or: hubClause },
    ],
  };
}

function hubEligible(orderHub: string | null | undefined, operatorHub: string): boolean {
  if (!orderHub) {
    return operatorHub === DEFAULT_HUB_KEY || hubsMatch(orderHub, operatorHub);
  }
  return hubsMatch(orderHub, operatorHub);
}

export async function listAvailableHhdOrders(userId: string, limit = 50): Promise<IHHDOrder[]> {
  const demoViewer = await isAppReviewHhdUser(userId);
  if (!demoViewer && !(await isHhdUserOnShift(userId))) return [];
  const operatorHub = await resolveOperatorHub(userId);
  const pool = unassignedPendingFilter(operatorHub);
  if (demoViewer) {
    delete (pool as { createdAt?: unknown }).createdAt;
    pool.isAppReviewDemo = true;
  } else {
    pool.isAppReviewDemo = { $ne: true };
  }
  const rows = await HHDOrder.find(pool)
    .sort({ createdAt: 1 })
    .limit(Math.min(100, Math.max(1, limit)));

  const numbers = rows.map((r) => r.orderId);
  if (!numbers.length) return [];

  const blocked = await Order.find({
    orderNumber: { $in: numbers },
    status: { $in: ['cancelled'] },
  })
    .select('orderNumber')
    .lean();
  const blockedSet = new Set(blocked.map((o) => String(o.orderNumber)));

  return rows.filter((row) => {
    if (blockedSet.has(row.orderId)) return false;
    return hubEligible(row.hubKey, operatorHub);
  });
}

/**
 * HHD tickets are keyed by the customer order number. Older tickets were stored
 * under the Mongo id, which is what the device was showing as a mismatched order.
 */
export async function findHhdOrderByRef(ref: string): Promise<IHHDOrder | null> {
  const id = String(ref || '').trim();
  if (!id) return null;
  const direct = await HHDOrder.findOne({ orderId: id });
  if (direct) return direct;

  const or: Record<string, unknown>[] = [{ orderNumber: id }];
  if (mongoose.isValidObjectId(id)) or.push({ _id: id });
  const customer = await Order.findOne({ $or: or }).select('_id orderNumber').lean();
  if (!customer) return null;
  const keys = [String(customer.orderNumber || ''), String(customer._id)].filter(Boolean);
  return HHDOrder.findOne({ orderId: { $in: keys } });
}

export async function alignHhdOrderId(ticket: IHHDOrder): Promise<IHHDOrder> {
  const previous = String(ticket.orderId || '').trim();
  if (!previous) return ticket;

  const or: Record<string, unknown>[] = [{ orderNumber: previous }];
  if (mongoose.isValidObjectId(previous)) or.push({ _id: previous });
  const customer = await Order.findOne({ $or: or }).select('orderNumber').lean();
  const canonical = String(customer?.orderNumber || '').trim();
  if (!canonical || canonical === previous) return ticket;

  const clash = await HHDOrder.findOne({ orderId: canonical, _id: { $ne: ticket._id } }).select('_id').lean();
  if (clash) return ticket;

  const updated = await HHDOrder.findOneAndUpdate(
    { _id: ticket._id, orderId: previous },
    { $set: { orderId: canonical } },
    { new: true },
  );
  if (!updated) {
    return (await HHDOrder.findById(ticket._id)) || ticket;
  }

  await Promise.all([
    HHDItem.updateMany({ orderId: previous }, { $set: { orderId: canonical } }),
    HHDBag.updateMany({ orderId: previous }, { $set: { orderId: canonical } }),
    HHDPhoto.updateMany({ orderId: previous }, { $set: { orderId: canonical } }),
    HHDAssignOrder.updateMany({ orderId: previous }, { $set: { orderId: canonical } }),
    HHDScannedItem.updateMany({ orderId: previous }, { $set: { orderId: canonical } }),
  ]);
  return updated;
}

export async function claimHhdOrder(userId: string, orderId: string): Promise<IHHDOrder> {
  if (!orderId) {
    throw new AppError('Order id is required', 400, 'VALIDATION_ERROR');
  }
  const demoViewer = await isAppReviewHhdUser(userId);
  if (!demoViewer && !(await isHhdUserOnShift(userId))) {
    throw new AppError('Start your shift before accepting orders', 403, 'NOT_ON_SHIFT');
  }

  const operatorHub = await resolveOperatorHub(userId);
  const existing = await findHhdOrderByRef(orderId);
  if (!existing) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }
  if ((existing.isAppReviewDemo === true) !== demoViewer) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }

  await fulfillment.assertCustomerOrderPickable(orderId);

  const owner = existing.userId ? String(existing.userId) : null;
  if (owner === userId) {
    if (existing.status === ORDER_STATUS.PENDING) {
      existing.status = ORDER_STATUS.RECEIVED as OrderStatus;
      if (!existing.assignedAt) existing.assignedAt = new Date();
      await existing.save();
    }
    await fulfillment.markCustomerPicking(orderId);
    await fulfillment.offerOrderWhenPickerAccepts(orderId);
    return existing;
  }
  if (owner) {
    throw new AppError('Another operator has already accepted this order.', 409, 'ORDER_ALREADY_ASSIGNED');
  }
  if (!isHsdBusinessDayTicket(existing)) {
    throw new AppError('This order is from a previous business day and cannot be picked up here.', 409, 'ORDER_NOT_ELIGIBLE');
  }

  if (!hubEligible(existing.hubKey, operatorHub)) {
    throw new AppError('This order does not belong to this hub', 403, 'WRONG_HUB');
  }

  const now = new Date();
  const claimed = await HHDOrder.findOneAndUpdate(
    {
      orderId,
      status: ORDER_STATUS.PENDING,
      $or: [{ userId: null }, { userId: { $exists: false } }],
    },
    {
      $set: {
        userId: new mongoose.Types.ObjectId(userId),
        assignedAt: now,
        status: ORDER_STATUS.RECEIVED,
        hubKey: existing.hubKey || operatorHub,
        slaDueAt:
          existing.slaDueAt ||
          (existing.targetTime
            ? new Date(now.getTime() + existing.targetTime * 60 * 1000)
            : undefined),
      },
    },
    { new: true },
  );

  if (!claimed) {
    throw new AppError('Another operator has already accepted this order.', 409, 'ORDER_ALREADY_ASSIGNED');
  }

  // Socket only — self-claim must not create an "assigned to you" inbox row.
  emitHhdAssignmentEvent(userId, 'assigned', { orderId: claimed.orderId, status: 'assigned' });
  await fulfillment.markCustomerPicking(orderId);
  await fulfillment.offerOrderWhenPickerAccepts(orderId);
  return claimed;
}
