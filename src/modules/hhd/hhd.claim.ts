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
import { resolveWarehouseKey } from '../picker/picker.hub';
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

async function canonicalHub(raw?: string | null): Promise<string> {
  const value = effectiveHubKey(raw);
  if (mongoose.connection.readyState !== 1) return value;
  try {
    return (await resolveWarehouseKey(value, { fallbackToDefault: false })) || value;
  } catch {
    return value;
  }
}

export async function hubsMatchCanonical(a?: string | null, b?: string | null): Promise<boolean> {
  const left = await canonicalHub(a);
  const right = await canonicalHub(b);
  return left.toLowerCase() === right.toLowerCase();
}

export async function resolveOperatorHub(userId: string): Promise<string> {
  const picker = (await PickerUser.findOne({ hhdUserId: userId }).select('currentLocationId').lean()) as {
    _id: mongoose.Types.ObjectId;
    currentLocationId?: string | null;
  } | null;
  if (picker) {
    // Hub change updates currentLocationId immediately. A STARTED shift can still
    // carry the hub that was booked earlier, including the leftover DS-Adyar-01 key.
    const fromLocation = String(picker.currentLocationId || '').trim();
    if (fromLocation) return canonicalHub(fromLocation);
    const assignment = (await PickerShiftAssignment.findOne({ userId: picker._id, status: 'STARTED' })
      .select('warehouseKey')
      .lean()) as { warehouseKey?: string | null } | null;
    const fromShift = String(assignment?.warehouseKey || '').trim();
    if (fromShift) return canonicalHub(fromShift);
  }
  const user = await HHDUser.findById(userId).select('warehouse darkstore').lean();
  return canonicalHub((user?.warehouse || user?.darkstore || null) as string | null);
}

async function unassignedPendingFilter(hubKey: string): Promise<Record<string, unknown>> {
  let aliases = [hubKey];
  if (mongoose.connection.readyState === 1) {
    const { hubKeyAliases } = await import('../picker/picker.hub');
    aliases = await hubKeyAliases(hubKey);
  }
  const hubClause: Record<string, unknown>[] = aliases.map((key) => ({ hubKey: key }));
  if (aliases.includes(DEFAULT_HUB_KEY) || hubKey === DEFAULT_HUB_KEY) {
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

async function hubEligible(orderHub: string | null | undefined, operatorHub: string): Promise<boolean> {
  if (!orderHub) {
    return (await canonicalHub(operatorHub)) === DEFAULT_HUB_KEY || hubsMatchCanonical(orderHub, operatorHub);
  }
  return hubsMatchCanonical(orderHub, operatorHub);
}

export async function listAvailableHhdOrders(userId: string, limit = 50): Promise<IHHDOrder[]> {
  const demoViewer = await isAppReviewHhdUser(userId);
  if (!demoViewer && !(await isHhdUserOnShift(userId))) return [];
  const operatorHub = await resolveOperatorHub(userId);
  const pool = await unassignedPendingFilter(operatorHub);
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

  const eligible: IHHDOrder[] = [];
  for (const row of rows) {
    if (blockedSet.has(row.orderId)) continue;
    if (await hubEligible(row.hubKey, operatorHub)) eligible.push(row);
  }
  return eligible;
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
    await fulfillment.openHubRiderOfferOnPickerAssigned(orderId);
    return existing;
  }
  if (owner) {
    throw new AppError('Another operator has already accepted this order.', 409, 'ORDER_ALREADY_ASSIGNED');
  }
  if (!isHsdBusinessDayTicket(existing)) {
    throw new AppError('This order is from a previous business day and cannot be picked up here.', 409, 'ORDER_NOT_ELIGIBLE');
  }

  if (!(await hubEligible(existing.hubKey, operatorHub))) {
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
  await fulfillment.openHubRiderOfferOnPickerAssigned(orderId);
  return claimed;
}
