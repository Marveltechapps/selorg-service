/**
 * Dark-store floor overrides for the admin Picking and Packed & Racked boards. Each action
 * performs the same state change the handheld or rider app would, so the apps, the customer
 * order and the boards stay in step; it is refused when the device has already moved on.
 */
import mongoose from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { eventBus } from '../../events/eventBus';
import { EVENT_TYPES } from '../../events/eventTypes';
import { recordAuditLog } from '../../services/audit.service';
import { emitOpsUpdate, emitToPicker } from '../../services/realtime.service';
import { orderRealtime } from '../../realtime/orderRealtime';
import { syncHsdStatusToOrder } from '../../services/hsdSync.service';
import * as fulfillment from '../orders/fulfillment.service';
import { Order } from '../orders/order.model';
import { PickerNotification } from '../picker/picker.models';
import { sameLocationKey } from '../admin/admin-scope.service';
import type { AdminScope } from '../../types/express';
import { HHDAssignmentLog, HHDAssignOrder, HHDItem, HHDOrder, HHDUser } from './hhd.models';
import { ITEM_STATUS, ORDER_STATUS } from './hhd.constants';
import { hydrateHhdItemsForOrder } from './hhd.catalog';
import { assertHhdPickerAssignable, chooseOnShiftHhdPicker, hubAliasSet, loadOnShiftPickers } from './hhd.shift-assign';
import { notifyHhdOrderAssignment } from './hhd.notification.service';

export interface FloorActor {
  userId?: string;
  name?: string;
  scope?: AdminScope;
  ipAddress?: string;
  userAgent?: string;
}

const objectId = z.string().refine((v) => mongoose.isValidObjectId(v), 'Choose a valid picker');
const note = z.string().trim().max(200, 'Note must be at most 200 characters').optional();

export const startPickingSchema = z.object({ pickerId: objectId.optional(), note }).strict();
export const completePickingSchema = z.object({ note }).strict();
export const handoverSchema = z.object({ note }).strict();

const NOT_STARTED = [ORDER_STATUS.PENDING, ORDER_STATUS.RECEIVED] as string[];
const IN_PICKING = [ORDER_STATUS.BAG_SCANNED, ORDER_STATUS.PICKING] as string[];
const RESOLVED_ITEMS = new Set<string>([ITEM_STATUS.SCANNED, ITEM_STATUS.NOT_FOUND, ITEM_STATUS.SUBSTITUTED, ITEM_STATUS.COMPLETED]);
const ACTIVE_PICKS = ['received', 'bag_scanned', 'picking', 'photo_verified', 'rack_assigned'];

async function assertInScope(scope: AdminScope | undefined, hub: string | null | undefined): Promise<void> {
  if (!scope || scope.mode === 'global') return;
  const aliases = await hubAliasSet(hub);
  const ok = scope.storeIds.some((key) => [...aliases].some((alias) => sameLocationKey(key, alias)));
  if (!ok) throw AppError.forbidden('This order belongs to a dark store outside your scope.', 'SCOPE_VIOLATION');
}

async function loadOpenCustomerOrder(orderNumber: string) {
  const customer = await fulfillment.findCustomerOrderByHhdOrderId(orderNumber);
  if (!customer) throw AppError.notFound('Order', orderNumber);
  if (customer.status === 'cancelled') throw AppError.conflict(`Order ${orderNumber} has been cancelled.`, 'ORDER_CANCELLED');
  return customer;
}

function audit(action: string, orderId: string, actor: FloorActor, details: Record<string, unknown>) {
  return recordAuditLog({
    module: action.startsWith('handover') ? 'bags' : 'picking',
    action,
    entityType: 'Order',
    entityId: orderId,
    userId: actor.userId,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    severity: 'warning',
    details,
  }).catch(() => undefined);
}

function worksAt(user: { darkstore?: string | null; warehouse?: string | null }, aliases: Set<string>): boolean {
  return [user.darkstore, user.warehouse].some((v) => aliases.has(String(v || '').trim().toLowerCase()));
}

export interface EligiblePicker {
  id: string;
  name: string;
  onShift: boolean;
  activeOrders: number;
}

/** Active handheld pickers of the order's dark store; on-shift and least busy first. */
export async function listEligiblePickers(orderId: string, actor: FloorActor): Promise<EligiblePicker[]> {
  const ticket = await HHDOrder.findOne({ orderId }).select('hubKey userId').lean();
  if (!ticket) throw AppError.notFound('Pick ticket', orderId);
  await assertInScope(actor.scope, ticket.hubKey);
  const aliases = await hubAliasSet(ticket.hubKey);
  const currentOwner = ticket.userId ? String(ticket.userId) : null;
  const shiftPickers = await loadOnShiftPickers();
  const onShift = new Set(shiftPickers.map((p) => p.hhdUserId));
  const onShiftHere = new Set(
    shiftPickers.filter((p) => [...p.hubKeys].some((k) => aliases.has(k))).map((p) => p.hhdUserId),
  );
  const users = await HHDUser.find({ isActive: true, role: { $in: ['picker', 'supervisor'] } })
    .select('name darkstore warehouse')
    .lean();
  const local = users.filter((u) => onShiftHere.has(String(u._id)) || worksAt(u, aliases));
  const counts = await HHDOrder.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { userId: { $in: local.map((u) => u._id) }, status: { $in: ACTIVE_PICKS } } },
    { $group: { _id: '$userId', n: { $sum: 1 } } },
  ]);
  const load = new Map(counts.map((c) => [String(c._id), c.n]));
  // Only pickers who can take work now, never the one who already holds it.
  return local
    .filter((u) => onShift.has(String(u._id)) && String(u._id) !== currentOwner)
    .map((u) => ({
      id: String(u._id),
      name: String((u as { name?: string }).name || 'Picker'),
      onShift: onShift.has(String(u._id)),
      activeOrders: load.get(String(u._id)) ?? 0,
    }))
    .sort((a, b) => Number(b.onShift) - Number(a.onShift) || a.activeOrders - b.activeOrders || a.name.localeCompare(b.name));
}

/** Pending pick -> In picking: assigns a picker (chosen, current, or the on-shift one) and starts the pick. */
export async function startPicking(orderId: string, input: z.infer<typeof startPickingSchema>, actor: FloorActor) {
  const ticket = await HHDOrder.findOne({ orderId }).lean();
  if (!ticket) throw AppError.notFound('Pick ticket', orderId);
  await assertInScope(actor.scope, ticket.hubKey);
  if (!NOT_STARTED.includes(String(ticket.status))) {
    throw AppError.conflict(`Picking for ${orderId} has already started on the handheld.`, 'PICK_ALREADY_STARTED');
  }
  await loadOpenCustomerOrder(orderId);

  let pickerId: string | null = null;
  let pickerName = '';
  if (input.pickerId) {
    const picker = await HHDUser.findOne({ _id: input.pickerId, isActive: true }).select('name darkstore warehouse').lean();
    if (!picker) throw AppError.notFound('Picker', input.pickerId);
    const eligible = await listEligiblePickers(orderId, actor);
    if (!eligible.some((p) => p.id === String(picker._id))) {
      throw AppError.badRequest(
        `${(picker as { name?: string }).name || 'This picker'} is not on shift at this dark store right now.`,
      );
    }
    pickerId = String(picker._id);
    pickerName = String((picker as { name?: string }).name || 'Picker');
    await assertHhdPickerAssignable(pickerId, pickerName);
  } else if (ticket.userId) {
    const current = await HHDUser.findById(ticket.userId).select('name isActive').lean();
    if (!current || (current as { isActive?: boolean }).isActive === false) {
      throw AppError.conflict('The assigned picker is no longer active. Choose another picker.', 'PICKER_INACTIVE');
    }
    pickerId = String(ticket.userId);
    pickerName = String((current as { name?: string }).name || 'Picker');
  } else {
    const best = await chooseOnShiftHhdPicker(String(ticket.hubKey || ''));
    if (!best) throw AppError.conflict('No picker is on shift for this dark store. Choose a picker.', 'NO_PICKER_ON_SHIFT');
    pickerId = best.hhdUserId;
    pickerName = best.name;
  }

  const now = new Date();
  const updated = await HHDOrder.findOneAndUpdate(
    { _id: ticket._id, status: ticket.status },
    {
      $set: {
        userId: new mongoose.Types.ObjectId(pickerId),
        status: ORDER_STATUS.PICKING,
        startedAt: now,
        ...(ticket.assignedAt && String(ticket.userId) === pickerId ? {} : { assignedAt: now }),
      },
    },
    { new: true },
  );
  if (!updated) throw AppError.conflict(`${orderId} changed on the handheld. Refresh and try again.`, 'PICK_CHANGED');

  await hydrateHhdItemsForOrder(orderId).catch((err) =>
    logger.warn('[floor] item hydrate failed', { orderId, error: (err as Error).message }),
  );
  const previous = ticket.userId ? String(ticket.userId) : null;
  if (previous !== pickerId) {
    await HHDAssignmentLog.create({
      orderId,
      hubKey: ticket.hubKey ?? undefined,
      action: previous ? 'reassigned' : 'assigned',
      fromPickerId: previous ? new mongoose.Types.ObjectId(previous) : null,
      toPickerId: new mongoose.Types.ObjectId(pickerId),
      toPickerName: pickerName,
      adminId: actor.userId,
      note: input.note || 'Picking started from the admin board',
    });
    await notifyHhdOrderAssignment(orderId, pickerId, previous).catch(() => undefined);
  }
  await fulfillment.onHhdStatusChanged(orderId, ORDER_STATUS.PICKING);
  void fulfillment.offerOrderWhenPickerAccepts(orderId).catch(() => undefined);
  void syncHsdStatusToOrder(orderId, ORDER_STATUS.PICKING);

  await audit('pick_start_admin', orderId, actor, {
    old: { status: ticket.status, pickerId: previous },
    new: { status: ORDER_STATUS.PICKING, pickerId, pickerName },
    note: input.note,
  });
  emitOpsUpdate('darkstore-floor', { orderId });
  return { orderId, status: ORDER_STATUS.PICKING, pickerId, pickerName, startedAt: now };
}

/** In picking -> Picked: every open line is recorded as picked, stock is consumed and the picker is freed. */
export async function completePicking(orderId: string, input: z.infer<typeof completePickingSchema>, actor: FloorActor) {
  const ticket = await HHDOrder.findOne({ orderId }).lean();
  if (!ticket) throw AppError.notFound('Pick ticket', orderId);
  await assertInScope(actor.scope, ticket.hubKey);
  if (!IN_PICKING.includes(String(ticket.status))) {
    const reason = NOT_STARTED.includes(String(ticket.status)) ? 'has not started yet' : 'is already picked';
    throw AppError.conflict(`Picking for ${orderId} ${reason}.`, 'INVALID_TRANSITION');
  }
  if (!ticket.userId) throw AppError.conflict(`${orderId} has no picker assigned.`, 'NO_PICKER');
  await fulfillment.assertCustomerOrderPickable(orderId);

  const items = await hydrateHhdItemsForOrder(orderId);
  if (!items.length) throw AppError.conflict(`${orderId} has no lines to pick.`, 'NO_ITEMS');

  const completedAt = new Date();
  const startedAt = ticket.startedAt ? new Date(ticket.startedAt) : completedAt;
  const pickTimeSeconds = Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000));
  const updated = await HHDOrder.findOneAndUpdate(
    { _id: ticket._id, status: ticket.status },
    {
      $set: {
        status: ORDER_STATUS.COMPLETED,
        startedAt,
        completedAt,
        pickTimeSeconds,
        pickTime: Math.round((pickTimeSeconds / 60) * 100) / 100,
      },
    },
    { new: true },
  );
  if (!updated) throw AppError.conflict(`${orderId} changed on the handheld. Refresh and try again.`, 'PICK_CHANGED');

  const open = items.filter((it) => !RESOLVED_ITEMS.has(String(it.status)));
  if (open.length) {
    await HHDItem.bulkWrite(
      open.map((it) => ({
        updateOne: {
          filter: { _id: it._id },
          update: { $set: { status: ITEM_STATUS.SCANNED, scannedQuantity: it.quantity } },
        },
      })),
    );
  }

  await fulfillment.onHhdStatusChanged(orderId, ORDER_STATUS.COMPLETED);
  await HHDAssignOrder.findOneAndUpdate(
    { orderId },
    { $set: { orderId, userId: ticket.userId, status: ORDER_STATUS.COMPLETED, completedAt } },
    { upsert: true, new: true },
  );
  eventBus.emit(EVENT_TYPES.ORDER_PICKED, { orderId, userId: String(ticket.userId), status: ORDER_STATUS.COMPLETED, completedAt });
  void syncHsdStatusToOrder(orderId, ORDER_STATUS.COMPLETED);
  if (typeof orderRealtime.notifyHhdUser === 'function') {
    orderRealtime.notifyHhdUser(String(ticket.userId), 'assignment:completed', {
      orderId,
      status: ORDER_STATUS.COMPLETED,
    });
  }

  const units = items.reduce((n, it) => n + (Number(it.quantity) || 0), 0);
  await audit('pick_complete_admin', orderId, actor, {
    old: { status: ticket.status, scannedUnits: items.reduce((n, it) => n + Math.min(it.quantity, it.scannedQuantity || 0), 0) },
    new: { status: ORDER_STATUS.COMPLETED, scannedUnits: units },
    linesMarkedPicked: open.length,
    note: input.note,
  });
  emitOpsUpdate('darkstore-floor', { orderId });
  return { orderId, status: ORDER_STATUS.COMPLETED, completedAt, linesMarkedPicked: open.length, units };
}

const HANDOVER_STAGES = ['accepted', 'at_store'];

/** Racked bag -> Out for delivery: the assigned rider collects it, the rack is freed and everyone is told. */
export async function handOverToRider(orderId: string, input: z.infer<typeof handoverSchema>, actor: FloorActor) {
  const order = await loadOpenCustomerOrder(orderId);
  await assertInScope(actor.scope, order.offerHubKey || (order as { storeId?: unknown }).storeId?.toString());
  if (['on-the-way', 'arrived', 'delivered'].includes(String(order.status)) || order.riderStage === 'picked_up') {
    throw AppError.conflict(`${orderId} is already out for delivery.`, 'ALREADY_HANDED_OVER');
  }
  if (!String(order.dispatchBay || '').trim()) {
    throw AppError.conflict(`The bag for ${orderId} is not on a rack yet.`, 'BAG_NOT_RACKED');
  }
  const stage = String(order.riderStage || '');
  if (!order.pickerId || !HANDOVER_STAGES.includes(stage)) {
    throw AppError.conflict('No rider has accepted this order yet. Assign a rider before handing over.', 'RIDER_NOT_ASSIGNED');
  }

  const pickedUpAt = new Date();
  const result = await Order.updateOne(
    { _id: order._id, riderStage: stage, status: order.status },
    {
      $set: { riderStage: 'picked_up', pickedUpAt, status: 'on-the-way', 'items.$[open].itemStatus': 'picked' },
      $push: {
        timeline: {
          status: 'on-the-way',
          timestamp: pickedUpAt,
          actor: actor.name ? `admin · ${actor.name}` : 'admin',
          note: input.note ? `Handed over to rider at the store: ${input.note}` : 'Handed over to rider at the store',
        },
      },
    },
    { arrayFilters: [{ 'open.itemStatus': 'pending' }] },
  );
  if (result.modifiedCount !== 1) {
    throw AppError.conflict(`${orderId} changed while handing over. Refresh and try again.`, 'ORDER_CHANGED');
  }
  const latest = await Order.findById(order._id);
  await fulfillment.releaseDispatchRack(order);
  await HHDAssignOrder.updateOne({ orderId }, { $set: { status: ORDER_STATUS.HANDED_OFF } }).catch(() => undefined);
  if (latest) void fulfillment.notifyOutForDelivery(latest);

  const riderId = String(order.pickerId);
  await PickerNotification.create({
    userId: order.pickerId,
    type: 'order.handover',
    title: 'Order handed over',
    body: `Order ${orderId} was handed to you at the store. Start the delivery.`,
    data: { orderId: String(order._id), orderNumber: orderId },
    read: false,
  }).catch((err) => logger.warn('[floor] rider notification failed', { orderId, error: (err as Error).message }));
  emitToPicker(riderId, 'order:status', { orderId: String(order._id), riderStage: 'picked_up', status: 'on-the-way' });

  await audit('handover_admin', orderId, actor, {
    old: { status: order.status, riderStage: stage, rack: order.dispatchBay },
    new: { status: 'on-the-way', riderStage: 'picked_up', rack: null },
    riderId,
    note: input.note,
  });
  emitOpsUpdate('darkstore-floor', { orderId });
  return { orderId, status: 'on-the-way', riderStage: 'picked_up', pickedUpAt, rack: order.dispatchBay };
}
