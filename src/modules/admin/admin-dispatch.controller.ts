import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Order } from '../orders/order.model';
import { PickerUser } from '../picker/picker.models';
import { adminAssignRider } from '../picker/picker.order.service';
import { assertRiderFreeForNewOrder } from '../picker/rider-lock';
import { AppError } from '../../utils/AppError';
import { assertDarkStoreAccess, darkStoreCandidates } from './staff-scope';
import { auditAdminAction } from './admin-audit';

/** Orders a rider can still be put on: placed, not cancelled, not yet with a rider who accepted it. */
const ASSIGNABLE_STATUSES = ['confirmed', 'getting-packed'];
const OPEN_RIDER_STAGES = [null, 'offered'];

export const assignableOrdersQuerySchema = z.object({
  q: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const dispatchAssignSchema = z.object({
  orderId: z.string().trim().min(1, 'Choose an order'),
  riderId: z.string().trim().refine((v) => mongoose.isValidObjectId(v), 'Choose a rider from the live list'),
  note: z.string().trim().max(200).optional(),
}).strict();

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** GET /admin/dispatch/assignable-orders — standard customer orders waiting for a rider. */
export async function listAssignableOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { q, limit } = req.query as unknown as z.infer<typeof assignableOrdersQuerySchema>;
    const filter: Record<string, unknown> = {
      deliveryType: { $ne: 'bulk' },
      status: { $in: ASSIGNABLE_STATUSES },
      riderStage: { $in: OPEN_RIDER_STAGES },
      pickerId: null,
    };
    const and: Record<string, unknown>[] = [];
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      and.push({ $or: [{ orderNumber: rx }, { customerName: rx }] });
    }
    const candidates = await darkStoreCandidates(req);
    if (candidates) {
      const storeIds = candidates.filter((c) => mongoose.isValidObjectId(c)).map((c) => new mongoose.Types.ObjectId(c));
      and.push({ storeId: { $in: storeIds } });
    }
    if (and.length) filter.$and = and;

    const orders = await Order.find(filter)
      .sort({ createdAt: 1 })
      .limit(limit)
      .select('orderNumber customerName deliveryAddress status createdAt totalBill items distanceKm etaMinutes')
      .lean();
    const now = Date.now();
    res.status(200).json({
      success: true,
      data: orders.map((o) => {
        const waitingMin = Math.max(0, Math.round((now - new Date(o.createdAt).getTime()) / 60000));
        return {
          id: String(o._id),
          orderNumber: o.orderNumber,
          customerName: o.customerName || 'Customer',
          address: [o.deliveryAddress?.line1, o.deliveryAddress?.city].filter(Boolean).join(', ') || '—',
          status: o.status,
          items: Array.isArray(o.items) ? o.items.length : 0,
          total: o.totalBill,
          distanceKm: o.distanceKm ?? null,
          waitingMinutes: waitingMin,
          priority: waitingMin >= 20 ? 'high' : waitingMin >= 10 ? 'medium' : 'low',
        };
      }),
      total: orders.length,
    });
  } catch (error) {
    next(error);
  }
}

/** POST /admin/dispatch/assign — put a free, online rider on an unassigned customer order. */
export async function assignOrderToRider(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId, riderId, note } = req.body as z.infer<typeof dispatchAssignSchema>;
    const order = await Order.findOne(mongoose.isValidObjectId(orderId) ? { _id: orderId } : { orderNumber: orderId })
      .select('_id orderNumber storeId status pickerId riderStage deliveryType')
      .lean();
    if (!order) throw AppError.notFound('Order', orderId);
    await assertDarkStoreAccess(req, order.storeId);
    if (order.deliveryType === 'bulk') {
      throw AppError.conflict('Bulk orders are dispatched in delivery batches', 'BULK_ORDER');
    }
    if (!ASSIGNABLE_STATUSES.includes(order.status)) {
      throw AppError.conflict(`Order is ${order.status}; it can no longer be assigned here`, 'ORDER_NOT_ASSIGNABLE');
    }
    if (order.pickerId) {
      throw AppError.conflict('Order already has a rider. Reassign it from the order page.', 'ORDER_ALREADY_ASSIGNED');
    }

    const rider = await PickerUser.findOne({ _id: riderId, workforceRole: { $ne: 'picker' } })
      .select('name isOnline currentLocationId')
      .lean() as { _id: mongoose.Types.ObjectId; name?: string; isOnline?: boolean; currentLocationId?: string } | null;
    if (!rider) throw AppError.notFound('Rider', riderId);
    await assertDarkStoreAccess(req, rider.currentLocationId);
    if (!rider.isOnline) throw AppError.conflict(`${rider.name || 'Rider'} is offline`, 'RIDER_OFFLINE');
    await assertRiderFreeForNewOrder(riderId, String(order._id));

    const result = await adminAssignRider(String(order._id), riderId, { note });
    await auditAdminAction(req, {
      module: 'riders',
      action: 'order_rider_assign',
      entityType: 'Order',
      entityId: String(order._id),
      details: {
        orderNumber: result.orderNumber,
        changes: { rider: { from: null, to: result.riderName }, riderStage: { from: order.riderStage ?? null, to: 'accepted' } },
        riderId,
        note: note ?? null,
      },
    });
    res.status(200).json({ success: true, data: result, message: `${result.orderNumber} assigned to ${result.riderName}` });
  } catch (error) {
    next(error);
  }
}
