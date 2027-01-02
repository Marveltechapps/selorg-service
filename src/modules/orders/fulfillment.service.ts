import mongoose from 'mongoose';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import { eventBus } from '../../events/eventBus';
import { EVENT_TYPES } from '../../events/eventTypes';
import { notifyOps } from '../admin-inbox/admin-inbox.service';
import { sendWebPush } from '../../services/webpush.service';
import { sendToTokens } from '../../services/fcm.service';
import { Order, IOrder } from './order.model';
import { Product } from '../products/products.model';
import { StoreInventory, WarehouseInventory } from '../products/store-inventory.model';
import { HHDOrder, HHDItem, HHDAssignOrder, HHDUser, HHDInventory, HHDRack } from '../hhd/hhd.models';
import { ORDER_STATUS, ORDER_PRIORITY, ZONE, ITEM_STATUS } from '../hhd/hhd.constants';
import { isCustomerOrderOffHsdLive } from '../hhd/hhd.shift-assign';
import { PickerUser, PickerNotification } from '../picker/picker.models';
import { PickerLocationPing } from '../picker/picker.rider.models';
import {
  notifyRiderAssigned,
  notifyRiderOrderCancelled,
  broadcastOfferToHub,
  listOnlineRiderIds,
} from '../../services/riderAssignment.notifier';
import { Notification, PushToken } from '../notifications/notifications.model';
import { NotificationHistory } from '../admin/notification-campaign.model';
import { emitOpsUpdate } from '../../services/realtime.service';
import { CATEGORIES } from '../notifications/notifications.constants';
import { orderRealtime } from '../../realtime/orderRealtime';
import { getBrand } from '../../config/brand';

export const DEFAULT_HUB_KEY = getBrand().operations.defaultHubKey;

/** Prefer the order's own hub, then the dark store it was assigned to. Adyar is only a last resort. */
export async function resolveFulfillmentHub(order: { offerHubKey?: string | null; storeId?: unknown }): Promise<string> {
  if (order.offerHubKey) return String(order.offerHubKey);
  if (order.storeId) {
    const { DarkStore } = await import('../store/dark-store.model');
    const store = await DarkStore.findById(order.storeId).select('code').lean();
    if (store?.code) return store.code;
  }
  return DEFAULT_HUB_KEY;
}

/** How long an open offer stays claimable before the sweeper re-offers it. */
const OFFER_TTL_MS = Math.max(
  15_000,
  Number(process.env.RIDER_OFFER_TTL_SECONDS || 60) * 1000,
);

const PICKING_HHD_STATUSES = new Set<string>([
  ORDER_STATUS.RECEIVED,
  ORDER_STATUS.BAG_SCANNED,
  ORDER_STATUS.PICKING,
  ORDER_STATUS.COMPLETED,
  ORDER_STATUS.PHOTO_VERIFIED,
  ORDER_STATUS.RACK_ASSIGNED,
]);

/** Pick is finished — stock should leave the shelf. */
const STOCK_CONSUME_HHD_STATUSES = new Set<string>([
  ORDER_STATUS.COMPLETED,
  ORDER_STATUS.PHOTO_VERIFIED,
  ORDER_STATUS.RACK_ASSIGNED,
  ORDER_STATUS.HANDED_OFF,
]);

const PICKED_HHD_ITEM_STATUSES = new Set<string>([
  ITEM_STATUS.SCANNED,
  ITEM_STATUS.FOUND,
  ITEM_STATUS.COMPLETED,
  ITEM_STATUS.SUBSTITUTED,
  'picked',
]);

function bagCodeForOrderNumber(orderNumber?: string | null): string {
  const raw = String(orderNumber || '')
    .replace(/^#?SG-?/i, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(-6) || '000000';
  return `SG-${raw}-A`;
}

/**
 * AUD-09 / RID-03: delivery OTP is still generated and stored on the order for
 * audit / legacy compatibility. Live rider completion (`completeDelivery`) does
 * **not** require or verify it — proof is photo + GPS. Do not remove generation
 * without updating e2e-order-spine and any clients that still read the field.
 */
function generateDeliveryOtp(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function fireAndForget(label: string, work: () => Promise<unknown>): void {
  setImmediate(() => {
    void work().catch((err) => {
      logger.warn(`[fulfillment] ${label} failed`, { error: (err as Error)?.message });
    });
  });
}

export async function findCustomerOrderByHhdOrderId(hhdOrderId: string): Promise<IOrder | null> {
  if (!hhdOrderId) return null;
  const byNumber = await Order.findOne({ orderNumber: hhdOrderId });
  if (byNumber) return byNumber;
  if (mongoose.isValidObjectId(hhdOrderId)) {
    return Order.findById(hhdOrderId);
  }
  return null;
}

export async function assertCustomerOrderPickable(hhdOrderId: string): Promise<IOrder> {
  const order = await findCustomerOrderByHhdOrderId(hhdOrderId);
  if (!order) {
    throw new AppError('Invalid order/package', 404, 'ORDER_NOT_FOUND');
  }
  if (order.status === 'cancelled') {
    throw new AppError('This order has been cancelled', 409, 'ORDER_CANCELLED');
  }
  const { assertWithinMaxOrderLifetime } = await import('./order-auto-cancel.service');
  assertWithinMaxOrderLifetime(order);
  return order;
}

export async function isCustomerOrderCancelled(hhdOrderId: string): Promise<boolean> {
  const order = await findCustomerOrderByHhdOrderId(hhdOrderId);
  return !order || order.status === 'cancelled';
}

export async function findCancelledOrderNumbers(orderNumbers: string[]): Promise<Set<string>> {
  if (!orderNumbers.length) return new Set();
  const blocked = await Order.find({
    orderNumber: { $in: orderNumbers },
    status: 'cancelled',
  })
    .select('orderNumber')
    .lean();
  return new Set(blocked.map((o) => String(o.orderNumber)));
}

const LIVE_HHD_STATUSES = [
  ORDER_STATUS.PENDING,
  ORDER_STATUS.RECEIVED,
  ORDER_STATUS.BAG_SCANNED,
  ORDER_STATUS.PICKING,
  ORDER_STATUS.PHOTO_VERIFIED,
  ORDER_STATUS.RACK_ASSIGNED,
];

function orderKeys(orderNumbers: string[]): { keys: string[]; objectIds: string[] } {
  const keys = [...new Set(orderNumbers.map((id) => String(id || '').trim()).filter(Boolean))];
  return { keys, objectIds: keys.filter((id) => mongoose.isValidObjectId(id)) };
}

/** Ticket ids the HSD app must drop: cancelled, out for delivery, arrived, or delivered. */
export async function findOrdersOffHsdLive(orderNumbers: string[]): Promise<Set<string>> {
  const { keys, objectIds } = orderKeys(orderNumbers);
  if (!keys.length) return new Set();
  const blocked = await Order.find({
    $or: [{ orderNumber: { $in: keys } }, ...(objectIds.length ? [{ _id: { $in: objectIds } }] : [])],
    status: { $in: ['cancelled', 'on-the-way', 'arrived', 'delivered'] },
  })
    .select('orderNumber status')
    .lean();
  const off = new Set<string>();
  for (const order of blocked) {
    if (!isCustomerOrderOffHsdLive(String(order.status))) continue;
    if (order.orderNumber) off.add(String(order.orderNumber));
    off.add(String(order._id));
  }
  return off;
}

/**
 * Dashboard (or rider) completion leaves the handheld ticket in a live status.
 * Close those tickets and tell the assigned device so the order leaves the live list.
 * Cancelled customer orders emit `assignment:cancelled`; other off-live statuses emit `assignment:completed`.
 */
export async function closeHhdTicketsOffLive(orderNumbers: string[]): Promise<void> {
  const { keys, objectIds } = orderKeys(orderNumbers);
  if (!keys.length) return;
  const customers = await Order.find({
    $or: [{ orderNumber: { $in: keys } }, ...(objectIds.length ? [{ _id: { $in: objectIds } }] : [])],
  })
    .select('orderNumber status')
    .lean();
  const statusByKey = new Map<string, string>();
  for (const order of customers) {
    const status = String(order.status || '');
    if (order.orderNumber) statusByKey.set(String(order.orderNumber), status);
    statusByKey.set(String(order._id), status);
  }
  const ticketIds = [
    ...new Set([...keys, ...customers.flatMap((order) => [String(order.orderNumber || ''), String(order._id)].filter(Boolean))]),
  ];
  const tickets = await HHDOrder.find({
    orderId: { $in: ticketIds },
    status: { $in: LIVE_HHD_STATUSES },
  }).select('orderId userId');
  if (!tickets.length) return;
  const now = new Date();
  await HHDOrder.updateMany(
    { _id: { $in: tickets.map((ticket) => ticket._id) } },
    { $set: { status: ORDER_STATUS.HANDED_OFF, completedAt: now } },
  );
  for (const ticket of tickets) {
    if (!ticket.userId) continue;
    if (typeof orderRealtime.notifyHhdUser !== 'function') continue;
    const customerStatus = statusByKey.get(String(ticket.orderId)) || '';
    const event =
      customerStatus === 'cancelled' ? 'assignment:cancelled' : 'assignment:completed';
    orderRealtime.notifyHhdUser(String(ticket.userId), event, {
      orderId: ticket.orderId,
      orderNumber: ticket.orderId,
      status: customerStatus === 'cancelled' ? 'cancelled' : 'completed',
      reason: customerStatus === 'cancelled' ? 'Order cancelled' : null,
      at: now.toISOString(),
    });
  }
}

function parseBagQr(qrCode: string): { bagId: string; litres: number; size: string; sizeLabel: string } | null {
  const trimmed = String(qrCode || '').trim();
  const match = trimmed.match(/^BAG-(\d+)-([A-Za-z]+)-([A-Za-z0-9-]+)$/i);
  if (!match) return null;
  const litres = parseInt(match[1], 10);
  const size = match[2].toUpperCase();
  return {
    bagId: trimmed,
    litres,
    size,
    sizeLabel: size === 'S' ? 'Small' : size === 'L' ? 'Large' : 'Medium',
  };
}

/** Accepts BAG-* QR, customer bagCode, or order number as the package identifier. */
export function resolvePackageScan(
  qrCode: string,
  orderId: string,
  bagCode?: string | null,
): { bagId: string; litres: number; size: string; sizeLabel: string } {
  const parsed = parseBagQr(qrCode);
  if (parsed) return parsed;

  const trimmed = String(qrCode || '').trim();
  const candidates = [orderId, bagCode].filter(Boolean).map((v) => String(v).trim().toUpperCase());
  if (trimmed && candidates.includes(trimmed.toUpperCase())) {
    return {
      bagId: bagCode || trimmed,
      litres: 0,
      size: 'M',
      sizeLabel: 'Order package',
    };
  }

  throw new AppError(
    'Invalid order/package',
    400,
    'INVALID_BAG_QR',
  );
}

export async function reserveInventoryForOrder(order: IOrder, session?: mongoose.ClientSession): Promise<void> {
  if (!order.storeId) {
    throw new AppError('This address is not covered by a dark store.', 409, 'OUT_OF_STOCK');
  }
  const merged = new Map<string, { productId: string; qty: number; name: string }>();
  for (const item of (order.items || []) as Array<{ productId?: unknown; quantity?: unknown; productName?: unknown }>) {
    const productId = item.productId ? String(item.productId) : '';
    const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
    if (!productId || !mongoose.isValidObjectId(productId) || qty < 1) continue;
    const prev = merged.get(productId);
    if (prev) prev.qty += qty;
    else merged.set(productId, { productId, qty, name: String(item.productName || 'Product') });
  }
  for (const item of merged.values()) {
    const updated = await StoreInventory.findOneAndUpdate(
      {
        productId: new mongoose.Types.ObjectId(item.productId),
        storeId: order.storeId,
        isAvailable: { $ne: false },
        $expr: {
          $gte: [{ $subtract: [{ $ifNull: ['$quantity', 0] }, { $ifNull: ['$reservedQty', 0] }] }, item.qty],
        },
      },
      { $inc: { reservedQty: item.qty } },
      { new: true, session },
    );
    if (!updated) {
      throw new AppError(
        `${item.name} is not available in the quantity you asked for at the store that delivers to this address.`,
        409,
        'OUT_OF_STOCK',
      );
    }
  }
}

/**
 * Return reserved units for a cancelled/voided order.
 * All SKU updates + the `inventoryReleasedAt` marker commit in one transaction so a
 * mid-loop failure cannot leave some SKUs dereserved while the claim is cleared
 * (which previously allowed silent reservedQty drift). Duplicate callers no-op.
 */
export async function releaseInventoryForOrder(order: IOrder): Promise<void> {
  if (!order?._id || order.stockConsumedAt) return;
  if (order.inventoryReleasedAt) return;

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const claimed = await Order.findOneAndUpdate(
        { _id: order._id, inventoryReleasedAt: null, stockConsumedAt: null },
        { $set: { inventoryReleasedAt: new Date() } },
        { new: true, session },
      );
      if (!claimed) return;

      const items = (claimed.items || []) as Array<{ productId?: unknown; quantity?: unknown }>;
      const merged = new Map<string, number>();
      for (const item of items) {
        const productId = item.productId ? String(item.productId) : '';
        const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
        if (!productId || !mongoose.isValidObjectId(productId) || qty < 1) continue;
        merged.set(productId, (merged.get(productId) || 0) + qty);
      }
      for (const [productId, qty] of merged) {
        const filter: Record<string, unknown> = { productId: new mongoose.Types.ObjectId(productId) };
        if (claimed.storeId) filter.storeId = claimed.storeId;
        await StoreInventory.updateOne(
          filter,
          [
            {
              $set: {
                reservedQty: {
                  $max: [0, { $subtract: [{ $ifNull: ['$reservedQty', 0] }, qty] }],
                },
              },
            },
          ],
          { session },
        );
      }
    });
  } catch (err) {
    logger.warn('[fulfillment] inventory release transaction failed; will retry on next cancel/reconcile', {
      orderId: String(order._id),
      error: (err as Error)?.message,
    });
    throw err;
  } finally {
    await session.endSession();
  }
}

/**
 * Reserved units should equal what open, not-yet-picked orders still hold.
 * Delivered orders from before `stockConsumedAt` existed must not count.
 * Skips inventory rows touched in the last two minutes so an in-flight checkout is not overwritten.
 */
const OPEN_RESERVATION_STATUSES = ['pending', 'confirmed', 'getting-packed'];
const RESERVATION_BATCH = 400;

export async function backfillDeliveredStockMarkers(): Promise<void> {
  const cutoff = new Date(Date.now() - 60 * 60 * 1000);
  await Order.updateMany(
    {
      status: 'delivered',
      stockConsumedAt: null,
      $or: [
        { deliveredAt: { $lte: cutoff } },
        { deliveredAt: null, updatedAt: { $lte: cutoff } },
      ],
    },
    { $set: { stockConsumedAt: new Date() } },
  );
}

export async function reconcileStoreReservations(): Promise<void> {
  await backfillDeliveredStockMarkers();

  const wanted = new Map<string, number>();
  let lastOrderId: mongoose.Types.ObjectId | null = null;
  for (;;) {
    const filter: Record<string, unknown> = {
      status: { $in: OPEN_RESERVATION_STATUSES },
      stockConsumedAt: null,
      inventoryReleasedAt: null,
      storeId: { $ne: null },
    };
    if (lastOrderId) filter._id = { $gt: lastOrderId };
    const orders = await Order.find(filter).select('_id storeId items').sort({ _id: 1 }).limit(RESERVATION_BATCH).lean();
    if (orders.length === 0) break;
    lastOrderId = orders[orders.length - 1]._id as mongoose.Types.ObjectId;
    for (const order of orders) {
      const storeId = order.storeId ? String(order.storeId) : '';
      if (!storeId) continue;
      for (const item of (order.items || []) as Array<{ productId?: unknown; quantity?: unknown }>) {
        const productId = item.productId ? String(item.productId) : '';
        const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
        if (!mongoose.isValidObjectId(productId) || qty < 1) continue;
        const key = `${storeId}:${productId}`;
        wanted.set(key, (wanted.get(key) || 0) + qty);
      }
    }
    if (orders.length < RESERVATION_BATCH) break;
  }

  const staleBefore = new Date(Date.now() - 2 * 60 * 1000);
  let lastRowId: mongoose.Types.ObjectId | null = null;
  let corrected = 0;
  for (;;) {
    const rowFilter: Record<string, unknown> = { updatedAt: { $lte: staleBefore } };
    if (lastRowId) rowFilter._id = { $gt: lastRowId };
    const rows = await StoreInventory.find(rowFilter)
      .select('_id storeId productId reservedQty')
      .sort({ _id: 1 })
      .limit(RESERVATION_BATCH)
      .lean();
    if (rows.length === 0) break;
    lastRowId = rows[rows.length - 1]._id as mongoose.Types.ObjectId;
    for (const row of rows) {
      const target = wanted.get(`${String(row.storeId)}:${String(row.productId)}`) || 0;
      const current = Math.max(0, Math.floor(Number(row.reservedQty) || 0));
      if (current === target) continue;
      const result = await StoreInventory.updateOne(
        { _id: row._id, reservedQty: row.reservedQty, updatedAt: { $lte: staleBefore } },
        { $set: { reservedQty: target } },
      );
      if (result.modifiedCount === 1) corrected += 1;
    }
    if (rows.length < RESERVATION_BATCH) break;
  }
  if (corrected > 0) {
    logger.info('[fulfillment] reconciled drifted stock reservations', { corrected });
  }
}

async function decrementDocuments(
  rows: Array<{ quantity: number; save: () => Promise<unknown> }>,
  qty: number,
): Promise<void> {
  let left = qty;
  for (const row of rows) {
    if (left <= 0) break;
    const have = Math.max(0, Math.floor(Number(row.quantity) || 0));
    const take = Math.min(have, left);
    if (take < 1) continue;
    row.quantity = have - take;
    await row.save();
    left -= take;
  }
}

/** Picked units for a completed order. Uses scanned HHD lines when the pick recorded them. */
async function resolvePickedLines(order: IOrder): Promise<Array<{ productId: string; qty: number }>> {
  const orderItems = (order.items || []) as Array<{
    productId?: unknown;
    productName?: unknown;
    quantity?: unknown;
    itemStatus?: unknown;
  }>;
  const hhdOrderId = String(order.orderNumber || order._id || '');
  const hhdItems = hhdOrderId ? await HHDItem.find({ orderId: hhdOrderId }).lean() : [];
  const pickedHhd = hhdItems.filter((item) => PICKED_HHD_ITEM_STATUSES.has(String(item.status || '')));

  if (pickedHhd.length > 0) {
    const codes = pickedHhd.map((item) => String(item.itemCode || '').trim()).filter(Boolean);
    const products = codes.length
      ? await Product.find({ sku: { $in: codes } }).select('_id sku').lean()
      : [];
    const idBySku = new Map(products.map((product) => [String(product.sku || '').toLowerCase(), String(product._id)]));
    const lines: Array<{ productId: string; qty: number }> = [];
    for (const item of pickedHhd) {
      const scanned = Math.max(0, Math.floor(Number(item.scannedQuantity) || 0));
      const ordered = Math.max(0, Math.floor(Number(item.quantity) || 0));
      const qty = scanned > 0 ? scanned : ordered;
      if (qty < 1) continue;
      const code = String(item.itemCode || '').trim();
      let productId = idBySku.get(code.toLowerCase()) || '';
      if (!productId && mongoose.isValidObjectId(code)) productId = code;
      if (!productId) {
        const named = orderItems.find(
          (line) => String(line.productName || '').trim().toLowerCase() === String(item.name || '').trim().toLowerCase(),
        );
        productId = named?.productId ? String(named.productId) : '';
      }
      if (!productId || !mongoose.isValidObjectId(productId)) continue;
      lines.push({ productId, qty });
    }
    if (lines.length > 0) return lines;
  }

  return orderItems
    .filter((item) => !['not_found', 'damaged'].includes(String(item.itemStatus || '')))
    .map((item) => ({
      productId: item.productId ? String(item.productId) : '',
      qty: Math.max(0, Math.floor(Number(item.quantity) || 0)),
    }))
    .filter((line) => mongoose.isValidObjectId(line.productId) && line.qty > 0);
}

async function decrementStockForLine(
  productId: string,
  pickedQty: number,
  reservedQty: number,
  storeId?: mongoose.Types.ObjectId | null,
): Promise<void> {
  const productObjectId = new mongoose.Types.ObjectId(productId);
  const picked = Math.max(0, Math.floor(pickedQty) || 0);
  const reserved = Math.max(0, Math.floor(reservedQty) || 0);
  if (picked > 0) {
    await Product.updateOne({ _id: productObjectId }, [
      {
        $set: {
          stockQuantity: { $max: [0, { $subtract: [{ $ifNull: ['$stockQuantity', 0] }, picked] }] },
          stock: { $max: [0, { $subtract: [{ $ifNull: ['$stock', 0] }, picked] }] },
        },
      },
    ]);
  }

  if (storeId && (picked > 0 || reserved > 0)) {
    await StoreInventory.updateOne({ productId: productObjectId, storeId }, [
      {
        $set: {
          quantity: { $max: [0, { $subtract: [{ $ifNull: ['$quantity', 0] }, picked] }] },
          reservedQty: { $max: [0, { $subtract: [{ $ifNull: ['$reservedQty', 0] }, reserved] }] },
        },
      },
    ]);
  }

  if (picked < 1) return;

  const warehouseRows = await WarehouseInventory.find({ productId: productObjectId }).sort({ quantity: -1 });
  await decrementDocuments(warehouseRows, picked);

  const product = await Product.findById(productObjectId).select('sku').lean();
  const sku = String(product?.sku || '').trim();
  if (sku) {
    const binRows = await HHDInventory.find({ sku, status: 'available' }).sort({ quantity: -1 });
    await decrementDocuments(binRows, picked);
  }
}

/**
 * Take picked units out of catalog, dark-store, and warehouse stock.
 * Runs once per order, when the pick is completed (or on delivery if the pick never did).
 */
export async function consumeInventoryForCompletedPick(order: IOrder): Promise<void> {
  if (!order?._id || order.status === 'cancelled' || order.isAppReviewDemo) return;
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, stockConsumedAt: null },
    { $set: { stockConsumedAt: new Date() } },
  );
  if (!claimed) return;

  try {
    const ordered = new Map<string, number>();
    for (const item of (claimed.items || []) as Array<{ productId?: unknown; quantity?: unknown }>) {
      const productId = item.productId ? String(item.productId) : '';
      const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
      if (!mongoose.isValidObjectId(productId) || qty < 1) continue;
      ordered.set(productId, (ordered.get(productId) || 0) + qty);
    }
    const picked = new Map<string, number>();
    for (const line of await resolvePickedLines(claimed)) {
      picked.set(line.productId, (picked.get(line.productId) || 0) + line.qty);
    }
    const productIds = new Set<string>([...ordered.keys(), ...picked.keys()]);
    for (const productId of productIds) {
      await decrementStockForLine(productId, picked.get(productId) || 0, ordered.get(productId) || 0, claimed.storeId);
    }
    logger.info('[fulfillment] stock reduced for completed pick', {
      orderId: String(claimed._id),
      orderNumber: claimed.orderNumber,
      lines: productIds.size,
    });
  } catch (err) {
    // Clear the claim so a later pick-complete / delivery retry can reduce stock.
    // Store updates use $max floors so a partial retry cannot drive stock negative.
    await Order.updateOne({ _id: order._id, stockConsumedAt: { $ne: null } }, { $set: { stockConsumedAt: null } });
    logger.warn('[fulfillment] stock reduction failed; stockConsumedAt cleared for retry', {
      error: (err as Error)?.message,
      orderId: String(order._id),
    });
  }
}

export async function consumeInventoryForDeliveredOrder(order: IOrder): Promise<void> {
  await consumeInventoryForCompletedPick(order);
}

async function createHhdPickTicket(order: IOrder): Promise<void> {
  const orderId = String(order.orderNumber || order._id);
  const existing = await HHDOrder.findOne({ orderId }).lean();
  if (existing) return;

  const items = (order.items || []) as Array<Record<string, unknown>>;
  const { catalogLinesForOrderItems } = await import('../hhd/hhd.catalog');
  const lines = items.length ? await catalogLinesForOrderItems(items) : [];
  const unitCount = lines.reduce((sum, line) => sum + line.quantity, 0) || 1;

  try {
    await HHDOrder.create({
      orderId,
      userId: null,
      hubKey: await resolveFulfillmentHub(order),
      zone: ZONE.A,
      itemCount: unitCount,
      lineCount: items.length || 1,
      unitCount,
      targetTime: 10,
      priority: ORDER_PRIORITY.HIGH,
      status: ORDER_STATUS.PENDING,
      recommendedBagSize: 'M',
    });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code !== 11000) throw err;
    return;
  }

  if (lines.length > 0) {
    await HHDItem.insertMany(lines.map((line) => ({ ...line, orderId })));
  }

  const { assignOpenTicketsToShiftPickers } = await import('../hhd/hhd.shift-assign');
  await assignOpenTicketsToShiftPickers();
}

async function confirmAndTagOrder(orderId: string): Promise<IOrder | null> {
  const order = await Order.findById(orderId);
  if (!order || order.status === 'cancelled') return order;

  const bagCode = order.bagCode || bagCodeForOrderNumber(order.orderNumber);
  const deliveryOtp = order.deliveryOtp || generateDeliveryOtp();
  const hubKey = await resolveFulfillmentHub(order);
  const set: Record<string, unknown> = {
    bagCode,
    deliveryOtp,
    offerHubKey: hubKey,
  };

  if (order.status === 'pending') {
    set.status = 'confirmed';
    await Order.updateOne(
      { _id: order._id, status: 'pending' },
      {
        $set: set,
        $push: {
          timeline: {
            status: 'confirmed',
            timestamp: new Date(),
            note: 'Order confirmed by store',
            actor: 'system',
          },
        },
      },
    );
  } else {
    await Order.updateOne({ _id: order._id }, { $set: set });
  }

  return Order.findById(orderId);
}

/** B5: true when a rider offer is already live (stage offered + unexpired TTL). */
export function shouldSkipDuplicateRiderOffer(
  order: { riderStage?: string | null; offerExpiresAt?: Date | string | null },
  nowMs: number = Date.now(),
): boolean {
  if (order.riderStage !== 'offered') return false;
  if (!order.offerExpiresAt) return false;
  return new Date(order.offerExpiresAt).getTime() > nowMs;
}

/**
 * Open-offer / first-accept-wins broadcast to eligible online riders at the hub.
 * Despite the historical name, this does NOT pre-assign a single rider — `pickerId`
 * stays null until `acceptOrder`'s conditional claim wins.
 */
export async function tryAutoAssignRiderForOrder(
  order: IOrder,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (order.isAppReviewDemo) {
    const offerExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    await Order.findByIdAndUpdate(order._id, {
      $set: {
        riderStage: 'offered',
        offerHubKey: order.offerHubKey || DEFAULT_HUB_KEY,
        offerExpiresAt,
        pickerId: null,
      },
    });
    return;
  }
  if (order.pickerId) {
    logger.info('[fulfillment] auto-assign skipped — rider already assigned', {
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      pickerId: String(order.pickerId),
    });
    return;
  }
  if (order.riderStage && ['accepted', 'at_store', 'picked_up', 'delivered'].includes(order.riderStage)) {
    logger.info('[fulfillment] auto-assign skipped — rider stage not offerable', {
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      riderStage: order.riderStage,
    });
    return;
  }
  const rawHub = order.offerHubKey || DEFAULT_HUB_KEY;
  const hubKey =
    (await canonicalizeHubKey(rawHub, { fallbackToDefault: false })) ||
    (await canonicalizeHubKey(rawHub, { fallbackToDefault: true })) ||
    DEFAULT_HUB_KEY;

  // B5: HHD claim and rack handoff can both call this. If the order is already
  // offered with a live TTL, skip re-broadcast to avoid duplicate rider offers —
  // unless `force` (HSD handover must renew TTL + push "ready at rack").
  if (!opts.force && shouldSkipDuplicateRiderOffer(order)) {
    logger.info('[fulfillment] rider offer already open — skip duplicate broadcast', {
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      offerExpiresAt: order.offerExpiresAt,
      hubKey,
    });
    return;
  }

  // Hub-scoped: only online riders whose currentLocationId resolves to this hub.
  const orderKind = order.deliveryType === 'bulk' ? 'bulk' : 'standard';
  const matched = await listOnlineRiderIds(orderKind, hubKey);

  // Mark the order offered even when nobody is online right now. Returning
  // early used to leave `riderStage: null`, which fails `availableOrdersFilter`
  // — so the order stayed invisible to every rider forever, including riders
  // who came online seconds later. Marked as offered, the sweeper re-broadcasts
  // it and it shows up in the rider's Orders tab in the meantime.
  const offerExpiresAt = new Date(Date.now() + OFFER_TTL_MS);
  await Order.findByIdAndUpdate(order._id, {
    $set: { riderStage: 'offered', offerHubKey: hubKey, offerExpiresAt, pickerId: null },
  });

  logger.info('[fulfillment] open offer created', {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    hubKey,
    hubRaw: rawHub,
    orderKind,
    eligibleRiderCount: matched.length,
    offerExpiresAt,
    force: !!opts.force,
  });

  if (!matched.length) {
    logger.warn('[fulfillment] no eligible riders online at hub — order left open for sweeper / go-online', {
      hubKey,
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      orderKind,
      force: !!opts.force,
    });
    return;
  }

  // Open-offer model: the order is shown to EVERY online rider at this hub and
  // the first to accept claims it via the conditional update in `acceptOrder`.
  // `pickerId` stays null on purpose — pre-assigning here would defeat the race
  // and leave the order stuck if that one rider ignored it.
  const addr = order.deliveryAddress;
  const deliverLabel = [addr?.line1, addr?.line2, addr?.city].filter(Boolean).join(', ') || '';
  const itemCount = Array.isArray(order.items) ? order.items.length : 0;
  // Socket reaches awake apps instantly; the FCM multicast is what reaches the
  // ones that are backgrounded, killed, or in Doze.
  const result = await broadcastOfferToHub(hubKey, matched, String(order._id), {
    orderNum: order.orderNumber,
    pickup: hubKey,
    deliver: deliverLabel,
    payout: order.deliveryFee ?? 0,
    distance: '',
    time: String(order.etaMinutes ?? 30),
    items: itemCount,
  });

  logger.info('[fulfillment] offered order to hub riders', {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    hubKey,
    ridersOnline: result.riders,
    devicesPushed: result.pushed,
    socketTargeted: matched.length,
    offerExpiresAt,
    force: !!opts.force,
  });
}

export async function runPostOrderIntegrations(
  _userId: string,
  response: Record<string, unknown>,
  _paymentStatus?: string,
  _methodType?: string,
  _totalBill?: number,
): Promise<void> {
  const orderId = String(response.id || response._id || '');
  if (!orderId || !mongoose.isValidObjectId(orderId)) return;

  try {
    const confirmed = await confirmAndTagOrder(orderId);
    if (!confirmed || confirmed.status === 'cancelled') return;

    const hubKey = confirmed.offerHubKey || DEFAULT_HUB_KEY;
    const orderEvent = {
      orderId: String(confirmed._id),
      orderNumber: confirmed.orderNumber,
      userId: String(confirmed.userId),
      hubKey,
      offerHubKey: hubKey,
      storeId: String(confirmed.storeId || hubKey),
      customerName: confirmed.customerName,
      amount: confirmed.totalBill,
      status: confirmed.status,
    };
    // Persist the dashboard notification before inventory and pick-ticket work.
    // Those steps can fail after the order is already confirmed, and the bus
    // listener does not wait for the inbox insert.
    eventBus.emit(EVENT_TYPES.ORDER_CREATED, orderEvent);
    eventBus.emit(EVENT_TYPES.ORDER_CONFIRMED, { ...orderEvent, status: 'confirmed' });
    await notifyOps({
      eventType: 'ORDER_CREATED',
      sourceService: 'fulfillment',
      entityId: orderEvent.orderId,
      orderId: orderEvent.orderId,
      orderNumber: confirmed.orderNumber,
      storeId: orderEvent.storeId,
      customerName: confirmed.customerName,
      amount: confirmed.totalBill,
      status: confirmed.status,
      metadata: { hubKey },
    });
    await notifyOps({
      eventType: 'ORDER_CONFIRMED',
      sourceService: 'fulfillment',
      entityId: orderEvent.orderId,
      orderId: orderEvent.orderId,
      orderNumber: confirmed.orderNumber,
      storeId: orderEvent.storeId,
      customerName: confirmed.customerName,
      amount: confirmed.totalBill,
      status: 'confirmed',
      metadata: { hubKey },
    });
    if (_methodType === 'cash') {
      await notifyOps({
        eventType: 'COD_ORDER',
        sourceService: 'fulfillment',
        entityId: orderEvent.orderId,
        orderId: orderEvent.orderId,
        orderNumber: confirmed.orderNumber,
        storeId: orderEvent.storeId,
        customerName: confirmed.customerName,
        amount: confirmed.totalBill,
        status: _paymentStatus,
        metadata: { hubKey },
      });
    } else if (_paymentStatus === 'paid') {
      await notifyOps({
        eventType: 'PAYMENT_SUCCESS',
        sourceService: 'fulfillment',
        entityId: orderEvent.orderId,
        orderId: orderEvent.orderId,
        orderNumber: confirmed.orderNumber,
        storeId: orderEvent.storeId,
        customerName: confirmed.customerName,
        amount: _totalBill ?? confirmed.totalBill,
        status: 'paid',
        metadata: { hubKey },
      });
    }

    await createHhdPickTicket(confirmed);

    fireAndForget('notify-confirmed', () =>
      notifyCustomerOrderLifecycle(confirmed, 'confirmed', { actor: 'system' }),
    );

  } catch (err) {
    logger.error('[fulfillment] runPostOrderIntegrations failed', {
      orderId,
      error: (err as Error)?.message,
    });
  }
}

/** Rider sees the order once a picker has accepted / started it. The rack is sent later, after the bag is placed. */
export async function offerOrderWhenPickerAccepts(
  hhdOrderId: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  const order = await findCustomerOrderByHhdOrderId(hhdOrderId);
  if (!order) {
    logger.warn('[fulfillment] rider offer skipped — customer order not found', { hhdOrderId });
    return;
  }
  if (order.status === 'cancelled') {
    logger.warn('[fulfillment] rider offer skipped — customer order cancelled', {
      hhdOrderId,
      orderId: String(order._id),
      orderNumber: order.orderNumber,
    });
    return;
  }
  // Prefer HHD ticket hub when customer offerHubKey is missing so riders at that
  // dark store still match listOnlineRiderIds / hub rooms.
  if (!order.offerHubKey) {
    const ticket = await HHDOrder.findOne({ orderId: hhdOrderId }).select('hubKey').lean();
    const hubFromTicket = String((ticket as { hubKey?: string } | null)?.hubKey || '').trim();
    if (hubFromTicket) {
      order.offerHubKey = hubFromTicket;
      await Order.updateOne({ _id: order._id }, { $set: { offerHubKey: hubFromTicket } });
    }
  }
  await tryAutoAssignRiderForOrder(order, opts);
}

/**
 * Single entry point: whenever an HHD ticket is assigned to a picker (auto,
 * dashboard, Accept, or floor start), open the hub-wide rider offer immediately.
 */
export async function openHubRiderOfferOnPickerAssigned(hhdOrderId: string): Promise<void> {
  const id = String(hhdOrderId || '').trim();
  if (!id) return;
  try {
    await markCustomerPicking(id);
    // force: true so a prior silent "offered with no riders" still rebroadcasts
    // the moment a picker is attached and riders are online.
    await offerOrderWhenPickerAccepts(id, { force: true });
    logger.info('[fulfillment] hub rider offer opened on picker assignment', { hhdOrderId: id });
  } catch (err) {
    logger.warn('[fulfillment] hub rider offer on picker assignment failed', {
      hhdOrderId: id,
      error: (err as Error).message,
    });
  }
}

export async function markCustomerPicking(hhdOrderId: string): Promise<void> {
  const order = await findCustomerOrderByHhdOrderId(hhdOrderId);
  if (!order || order.status === 'cancelled') return;
  if (order.status !== 'confirmed') return;

  await Order.updateOne(
    { _id: order._id, status: 'confirmed' },
    {
      $set: { status: 'getting-packed' },
      $push: {
        timeline: {
          status: 'getting-packed',
          timestamp: new Date(),
          note: 'Order is being packed',
          actor: 'darkstore',
        },
      },
    },
  );

  eventBus.emit(EVENT_TYPES.ORDER_PICKING_STARTED, {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    userId: String(order.userId),
    hubKey: order.offerHubKey || DEFAULT_HUB_KEY,
    offerHubKey: order.offerHubKey || DEFAULT_HUB_KEY,
    status: 'getting-packed',
  });
  const latest = await Order.findById(order._id);
  if (latest) {
    fireAndForget('notify-packing', () =>
      notifyCustomerOrderLifecycle(latest, 'getting-packed', { actor: 'darkstore' }),
    );
  }
}

export async function onHhdStatusChanged(hhdOrderId: string, hhdStatus: string): Promise<void> {
  if (PICKING_HHD_STATUSES.has(hhdStatus) || hhdStatus === ORDER_STATUS.PENDING) {
    if (hhdStatus !== ORDER_STATUS.PENDING) {
      await markCustomerPicking(hhdOrderId);
      // Covers HSD resume / start-picking paths that never hit claimHhdOrder.
      // tryAutoAssignRiderForOrder is idempotent (B5 skip when offer already live).
      try {
        await offerOrderWhenPickerAccepts(hhdOrderId);
      } catch (err) {
        logger.warn('[fulfillment] rider offer on HHD status change failed', {
          hhdOrderId,
          hhdStatus,
          error: (err as Error).message,
        });
      }
    }
  }
  if (STOCK_CONSUME_HHD_STATUSES.has(hhdStatus)) {
    const customer = await findCustomerOrderByHhdOrderId(hhdOrderId);
    if (customer) await consumeInventoryForCompletedPick(customer);
  }
}

/**
 * Free only the slot this order is still sitting on.
 * Matching the bay code alone would also clear a newer bag that was just scanned
 * onto the same rack after this order left.
 */
export async function releaseDispatchRack(order: {
  orderNumber?: string | null;
  dispatchBay?: string | null;
}): Promise<void> {
  const orderNumber = String(order.orderNumber || '').trim();
  if (!orderNumber) return;
  await HHDRack.updateMany(
    { currentOrderId: orderNumber },
    {
      $set: { isAvailable: true, riderName: null, riderId: null, assignedAt: null },
      $unset: { currentOrderId: 1 },
    },
  );
}

/** Customer statuses where the bag can no longer be sitting on a rack. */
const OFF_RACK_STATUSES = ['on-the-way', 'arrived', 'delivered', 'cancelled'];
const OFF_RACK_RIDER_STAGES = ['picked_up', 'delivered'];

/** True while the bag is still waiting on the rack for the rider. */
export async function rackSlotHeldForRider(orderId: string): Promise<boolean> {
  const customer = await findCustomerOrderByHhdOrderId(orderId);
  if (!customer) return false;
  if (OFF_RACK_STATUSES.includes(String(customer.status))) return false;
  const stage = String(customer.riderStage || '');
  return !OFF_RACK_RIDER_STAGES.includes(stage) && stage !== 'cancelled';
}

/** Frees every slot held by `orderNumber` except `keepRackId` (an order sits on one slot at a time). */
export async function releaseOtherRackSlots(orderNumber: string, keepRackId: unknown): Promise<void> {
  await HHDRack.updateMany(
    { currentOrderId: orderNumber, _id: { $ne: keepRackId } },
    {
      $set: { isAvailable: true, riderName: null, riderId: null, assignedAt: null },
      $unset: { currentOrderId: 1 },
    },
  );
}

/** Empty racks whose orders have left the store (collected, out for delivery, delivered or cancelled). */
export async function releaseCollectedDispatchRacks(): Promise<void> {
  const occupied = await HHDRack.find({ isAvailable: false })
    .select('currentOrderId')
    .lean();
  if (!occupied.length) return;
  const orderIds = [...new Set(occupied.map((rack) => String(rack.currentOrderId || '').trim()).filter(Boolean))];
  if (!orderIds.length) return;
  const collected = await Order.find({
    orderNumber: { $in: orderIds },
    $or: [{ riderStage: { $in: OFF_RACK_RIDER_STAGES } }, { status: { $in: OFF_RACK_STATUSES } }],
  })
    .select('orderNumber dispatchBay')
    .lean();
  await Promise.all(collected.map((order) => releaseDispatchRack(order)));
}

/**
 * Collapse warehouse / darkstore / ObjectId / code aliases to the same key used on
 * CustomerOrder.offerHubKey and rider currentLocationId. Returns null when unresolved
 * (caller decides whether to fall back to DEFAULT_HUB_KEY).
 */
export async function canonicalizeHubKey(
  raw?: string | null,
  opts: { fallbackToDefault?: boolean } = {},
): Promise<string | null> {
  const value = String(raw || '').trim();
  if (!value) {
    return opts.fallbackToDefault === false ? null : DEFAULT_HUB_KEY;
  }
  const { resolveWarehouseKey } = await import('../picker/picker.hub');
  return resolveWarehouseKey(value, {
    fallbackToDefault: opts.fallbackToDefault !== false,
  });
}

/** Read-only handover checks; run before claiming a rack slot so a rejected scan holds nothing. */
export async function assertReadyForHandover(hhdOrderId: string, hub?: string | null) {
  const customer = await findCustomerOrderByHhdOrderId(hhdOrderId);
  if (!customer) {
    throw new AppError('Invalid order/package', 404, 'ORDER_NOT_FOUND');
  }
  if (customer.status === 'cancelled') {
    throw new AppError('This order has been cancelled', 409, 'ORDER_CANCELLED');
  }

  const existingHandover = await HHDAssignOrder.findOne({
    orderId: hhdOrderId,
    handedOver: true,
  }).lean();
  // `offered` is set when the order is confirmed, before the bag is racked.
  // Only a finished rack scan, or a rider who already left with the bag, blocks another scan.
  const riderHasBag =
    customer.riderStage === 'picked_up' || customer.riderStage === 'delivered';
  if (existingHandover || riderHasBag) {
    throw new AppError('Order already handed over', 409, 'ALREADY_HANDED_OVER');
  }

  if (!['confirmed', 'getting-packed'].includes(customer.status)) {
    throw new AppError(`Order is ${customer.status} and can't be racked`, 409, 'WRONG_STATUS');
  }

  // Compare canonical hubs (ObjectId vs code vs warehouse alias) — strict string
  // equality previously rejected valid same-store handovers and blocked auto-assign.
  if (hub && customer.offerHubKey) {
    const operatorHub = await canonicalizeHubKey(hub, { fallbackToDefault: false });
    const orderHub = await canonicalizeHubKey(customer.offerHubKey, { fallbackToDefault: false });
    if (operatorHub && orderHub && operatorHub !== orderHub) {
      logger.warn('[fulfillment] handover hub mismatch', {
        orderNumber: customer.orderNumber,
        operatorHubRaw: hub,
        operatorHub,
        orderHubRaw: customer.offerHubKey,
        orderHub,
      });
      throw new AppError('This order does not belong to this hub', 409, 'WRONG_HUB');
    }
  }
  return customer;
}

export async function completeHandover(input: {
  hhdOrderId: string;
  scannedBy: string;
  hub?: string | null;
  bagId?: string | null;
  packageId?: string | null;
  deviceId?: string | null;
  /** Rack / bay code shown to riders (e.g. Rack-D1-Slot3). Persisted on CustomerOrder.dispatchBay. */
  dispatchBay?: string | null;
  rackCode?: string | null;
}): Promise<{ orderNumber: string; customerOrderId: string; dispatchBay: string | null }> {
  const customer = await assertReadyForHandover(input.hhdOrderId, input.hub);

  const now = new Date();
  const bagCode = input.bagId || customer.bagCode || bagCodeForOrderNumber(customer.orderNumber);
  const dispatchBay =
    String(input.dispatchBay || input.rackCode || customer.dispatchBay || '').trim() || null;

  const keepAssignedRider =
    customer.riderStage === 'accepted' || customer.riderStage === 'at_store';
  // Prefer the order's existing hub, then the HSD operator hub, then default —
  // always canonicalize so listOnlineRiderIds / assignorders match the same key.
  const canonicalOfferHub =
    (await canonicalizeHubKey(customer.offerHubKey, { fallbackToDefault: false })) ||
    (await canonicalizeHubKey(input.hub, { fallbackToDefault: false })) ||
    DEFAULT_HUB_KEY;
  // Renew open-offer TTL immediately so GET assignorders includes this order
  // for every eligible hub rider without waiting for the sweeper. Packing
  // usually exceeds the early HSD-accept TTL, which previously left offers
  // invisible after rack handoff.
  const offerExpiresAt = keepAssignedRider ? undefined : new Date(Date.now() + OFFER_TTL_MS);
  const claimed = await Order.findOneAndUpdate(
    {
      _id: customer._id,
      status: { $in: ['confirmed', 'getting-packed'] },
      $or: [
        { riderStage: null },
        { riderStage: { $exists: false } },
        { riderStage: { $in: ['offered', 'accepted', 'at_store', 'cancelled'] } },
      ],
    },
    {
      $set: {
        status: 'getting-packed',
        riderStage: keepAssignedRider ? customer.riderStage : 'offered',
        ...(keepAssignedRider ? {} : { pickerId: null }),
        bagCode,
        ...(dispatchBay ? { dispatchBay } : {}),
        offerHubKey: canonicalOfferHub,
        deliveryOtp: customer.deliveryOtp || generateDeliveryOtp(),
        ...(offerExpiresAt ? { offerExpiresAt } : {}),
      },
      $push: {
        timeline: {
          status: 'getting-packed',
          timestamp: now,
          note: dispatchBay
            ? `Package racked at ${dispatchBay} — ready for rider pickup`
            : 'Package handed over for delivery',
          actor: 'darkstore',
        },
      },
    },
    { new: true },
  );

  if (!claimed) {
    throw new AppError('Order already handed over', 409, 'ALREADY_HANDED_OVER');
  }

  logger.info('[fulfillment] rack handover completed', {
    orderId: String(claimed._id),
    orderNumber: claimed.orderNumber,
    previousStatus: customer.status,
    nextStatus: claimed.status,
    riderStage: claimed.riderStage,
    pickerId: claimed.pickerId ? String(claimed.pickerId) : null,
    offerHubKey: claimed.offerHubKey || null,
    offerExpiresAt: claimed.offerExpiresAt || null,
    dispatchBay: claimed.dispatchBay || null,
    deliveryType: claimed.deliveryType || null,
    hubInput: input.hub || null,
    canonicalOfferHub,
    keepAssignedRider,
    willAutoAssign: !keepAssignedRider && !claimed.pickerId,
    scannedBy: input.scannedBy,
  });

  await HHDAssignOrder.findOneAndUpdate(
    { orderId: input.hhdOrderId },
    {
      $set: {
        orderId: input.hhdOrderId,
        userId: new mongoose.Types.ObjectId(input.scannedBy),
        status: 'handed_off',
        completedAt: now,
        scannedBy: input.scannedBy,
        scannedAt: now,
        hub: input.hub || claimed.offerHubKey || undefined,
        bagId: bagCode,
        packageId: input.packageId || bagCode,
        customerOrderId: claimed._id,
        handedOver: true,
        deviceId: input.deviceId || undefined,
      },
    },
    { upsert: true },
  );

  const eventPayload = {
    orderId: String(claimed._id),
    orderNumber: claimed.orderNumber,
    userId: String(claimed.userId),
    bagCode,
    hubKey: claimed.offerHubKey || DEFAULT_HUB_KEY,
    offerHubKey: claimed.offerHubKey || DEFAULT_HUB_KEY,
    dispatchBay,
    rackCode: dispatchBay,
    status: claimed.status,
    riderStage: claimed.riderStage,
  };

  eventBus.emit(EVENT_TYPES.ORDER_HANDED_OVER, eventPayload);
  eventBus.emit(EVENT_TYPES.ORDER_HHD_SCANNED, eventPayload);
  eventBus.emit(EVENT_TYPES.ORDER_PICKED, eventPayload);

  await consumeInventoryForCompletedPick(claimed);

  // Auto-assign must not depend on customer/inbox notify succeeding — those
  // failures previously swallowed the hub broadcast and left riders without
  // socket/FCM while the DB offer was already open.
  if (!keepAssignedRider && !claimed.pickerId) {
    fireAndForget('auto-assign-after-handover', async () => {
      logger.info('[fulfillment] auto-assign triggered after rack handover', {
        orderId: String(claimed._id),
        orderNumber: claimed.orderNumber,
        offerHubKey: claimed.offerHubKey || canonicalOfferHub,
        force: true,
      });
      await tryAutoAssignRiderForOrder(claimed, { force: true });
    });
  }

  fireAndForget('notify-handover', async () => {
    await notifyCustomerOrderLifecycle(claimed, 'getting-packed', { actor: 'darkstore', note: 'ready' });
    await notifyHubRiders(
      claimed,
      'New delivery available',
      dispatchBay
        ? `Order ${claimed.orderNumber} ready at ${dispatchBay}`
        : `Order ${claimed.orderNumber} is ready for pickup`,
    );
    const { tryFormBulkBatch } = await import('../delivery/bulk-detect.service');
    await tryFormBulkBatch(claimed.offerHubKey || DEFAULT_HUB_KEY);
  });

  return {
    orderNumber: claimed.orderNumber,
    customerOrderId: String(claimed._id),
    dispatchBay,
  };
}

export async function onCustomerOrderCancelled(
  order: IOrder,
  opts?: { riderCause?: 'customer' | 'expiry' | 'rider'; customerNote?: string; actor?: string },
): Promise<void> {
  try {
    await releaseInventoryForOrder(order);
  } catch (err) {
    logger.warn('[fulfillment] inventory release on cancel failed', { error: (err as Error)?.message });
  }

  const hhdOrderId = String(order.orderNumber || '');
  if (hhdOrderId) {
    const hhd = await HHDOrder.findOne({ orderId: hhdOrderId });
    if (hhd && hhd.status !== ORDER_STATUS.COMPLETED) {
      const assignedUserId = hhd.userId ? String(hhd.userId) : null;
      // A handed-off bag already left the pick list. Keep that record, but still
      // tell the HSD device the customer order is no longer live.
      if (hhd.status !== ORDER_STATUS.HANDED_OFF) {
        await HHDItem.deleteMany({ orderId: hhdOrderId });
        await HHDOrder.deleteOne({ orderId: hhdOrderId });
      }
      if (assignedUserId && typeof orderRealtime.notifyHhdUser === 'function') {
        orderRealtime.notifyHhdUser(assignedUserId, 'assignment:cancelled', {
          orderId: hhdOrderId,
          orderNumber: hhdOrderId,
          status: 'cancelled',
          reason: opts?.customerNote || 'Order cancelled',
          at: new Date().toISOString(),
        });
      }
    }
  }

  // Capture before clearing — ORDER_CANCELLED must not rely on post-clear pickerId,
  // and the rider notification must target only this rider (never the hub room).
  const riderHoldStages = ['offered', 'accepted', 'at_store', 'picked_up'];
  const assignedRiderId =
    order.pickerId && riderHoldStages.includes(String(order.riderStage || ''))
      ? String(order.pickerId)
      : null;

  if (order.pickerId && riderHoldStages.includes(String(order.riderStage || ''))) {
    await Order.updateOne(
      { _id: order._id },
      { $set: { pickerId: null, riderStage: 'cancelled' } },
    );
    if (order.pickerId) {
      await PickerUser.updateOne({ _id: order.pickerId, activeOrderId: String(order._id) }, { $set: { activeOrderId: null } });
    }
  }

  if (order.riderStage !== 'picked_up') {
    await releaseDispatchRack(order).catch((err) =>
      logger.warn('[fulfillment] rack release on cancel failed', { error: (err as Error)?.message }),
    );
  }

  eventBus.emit(EVENT_TYPES.ORDER_CANCELLED, {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    userId: String(order.userId),
    // Informational only — rider delivery uses notifyRiderOrderCancelled below,
    // not the RIDER_EVENTS hub bridge (avoids leaking cancels to unrelated riders).
    pickerId: assignedRiderId || undefined,
  });

  if (assignedRiderId) {
    fireAndForget('notify-rider-cancelled', () =>
      notifyRiderOrderCancelled(assignedRiderId, String(order._id), {
        orderNum: order.orderNumber ? String(order.orderNumber) : undefined,
        cause: opts?.riderCause || 'customer',
      }),
    );
  }

  fireAndForget('notify-cancelled', () =>
    notifyCustomerOrderLifecycle(order, 'cancelled', { actor: opts?.actor || 'customer', note: opts?.customerNote }),
  );
}

export async function notifyCustomerOrderLifecycle(
  order: IOrder | Record<string, unknown>,
  status: string,
  _opts?: { actor?: string; note?: string },
): Promise<void> {
  if ((order as IOrder).isAppReviewDemo === true) return;
  const userId = String((order as IOrder).userId || (order as { userId?: unknown }).userId || '');
  const orderNumber = String((order as IOrder).orderNumber || '');
  const orderId = String((order as IOrder)._id || '');
  if (!userId || !mongoose.isValidObjectId(userId)) return;

  const copy = customerNotificationCopy(status, orderNumber, _opts?.note);
  if (!copy) return;

  const dedupeKey = `order:${orderId}:${status}:${_opts?.note || 'default'}`;
  try {
    const created = await Notification.create({
      userId: new mongoose.Types.ObjectId(userId),
      title: copy.title,
      body: copy.body,
      read: false,
      category: CATEGORIES.ORDER,
      data: { orderId, orderNumber, status, type: copy.type },
      dedupeKey,
      deliveryStatus: 'pending',
    });
    orderRealtime.publishInboxNotification(userId, created);
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code !== 11000) {
      logger.warn('[fulfillment] inbox notification failed', { error: (err as Error)?.message });
    }
  }

  let delivered = 0;
  const attempted: string[] = [];
  try {
    const tokens = await PushToken.find({ userId, active: true }).lean();
    const fcmTokens: string[] = [];
    for (const token of tokens) {
      if (token.platform === 'web' && token.webSubscription?.endpoint && token.webSubscription.keys?.p256dh && token.webSubscription.keys?.auth) {
        attempted.push('web-push');
        const result = await sendWebPush(
          {
            endpoint: token.webSubscription.endpoint,
            keys: { p256dh: token.webSubscription.keys.p256dh, auth: token.webSubscription.keys.auth },
          },
          { title: copy.title, body: copy.body, data: { orderId, orderNumber, status } },
        );
        if (result.sent) delivered += 1;
        else {
          logger.warn('[fulfillment] web-push send failed', { error: result.error, orderId });
          if (result.gone) {
            await PushToken.updateOne(
              { userId, token: token.webSubscription.endpoint },
              { $set: { active: false } },
            );
          }
        }
      } else if (token.platform !== 'web' && token.tokenType !== 'expo' && token.token) {
        attempted.push('fcm');
        fcmTokens.push(token.token);
      } else {
        attempted.push(token.tokenType || 'unknown');
      }
    }
    if (fcmTokens.length) {
      delivered += await sendToTokens(fcmTokens, {
        title: copy.title,
        body: copy.body,
        data: { orderId, orderNumber, status, type: copy.type },
      });
    }
    await Notification.updateOne(
      { dedupeKey },
      {
        $set: {
          deliveryStatus:
            delivered > 0 && delivered === attempted.length
              ? 'delivered'
              : delivered > 0
                ? 'partial'
                : attempted.length
                  ? 'failed'
                  : 'skipped',
          channelsAttempted: attempted,
          failureReason: delivered > 0 ? null : attempted.includes('fcm') ? 'fcm_send_failed' : null,
        },
      },
    );
  } catch (err) {
    logger.warn('[fulfillment] push dispatch failed', { error: (err as Error)?.message });
  }

  try {
    const historyStatus = delivered > 0 ? 'delivered' : attempted.length ? 'failed' : 'skipped';
    await NotificationHistory.findOneAndUpdate(
      { dedupeKey },
      {
        $set: {
          userId,
          templateName: copy.title,
          title: copy.title,
          body: copy.body,
          category: CATEGORIES.ORDER,
          channel: delivered > 0 ? (attempted.includes('fcm') ? 'push' : 'web-push') : 'in-app',
          status: historyStatus,
          failureReason: delivered > 0 ? null : attempted.includes('fcm') ? 'fcm_send_failed' : null,
          sentAt: new Date(),
        },
        $setOnInsert: { retryCount: 0, dedupeKey },
      },
      { upsert: true },
    );
    emitOpsUpdate('alerts', { orderId, orderNumber });
  } catch (err) {
    logger.warn('[fulfillment] alert history failed', { error: (err as Error)?.message });
  }
}

/** Ad-hoc message from ops to the customer of an order: inbox entry + device push. Returns devices reached. */
export async function sendCustomerOrderMessage(
  order: IOrder,
  title: string,
  body: string,
  dedupeKey: string,
): Promise<number> {
  const userId = String(order.userId || '');
  if (!userId || !mongoose.isValidObjectId(userId)) return 0;
  const orderId = String(order._id);
  const data = { orderId, orderNumber: String(order.orderNumber || ''), type: 'ops_message' };
  const created = await Notification.create({
    userId: new mongoose.Types.ObjectId(userId),
    title,
    body,
    read: false,
    category: CATEGORIES.ORDER,
    data,
    dedupeKey,
    deliveryStatus: 'pending',
  });
  orderRealtime.publishInboxNotification(userId, created);

  const tokens = await PushToken.find({ userId, active: true, platform: { $ne: 'web' }, tokenType: { $ne: 'expo' } }).select('token').lean();
  const delivered = await sendToTokens(tokens.map((t) => t.token).filter(Boolean), { title, body, data });
  await Notification.updateOne(
    { _id: created._id },
    {
      $set: {
        deliveryStatus: delivered > 0 ? 'delivered' : tokens.length ? 'failed' : 'skipped',
        channelsAttempted: tokens.length ? ['fcm'] : [],
        failureReason: delivered > 0 || !tokens.length ? null : 'fcm_send_failed',
      },
    },
  );
  return delivered;
}

export async function notifyPaymentOutcome(
  order: IOrder,
  outcome: string,
  opts?: { reason?: string },
): Promise<void> {
  const status = outcome === 'success' ? 'confirmed' : 'cancelled';
  await notifyCustomerOrderLifecycle(order, status, { note: opts?.reason || outcome });
  const eventType = outcome === 'success'
    ? 'PAYMENT_SUCCESS'
    : outcome === 'timeout'
      ? 'PAYMENT_TIMEOUT'
      : 'PAYMENT_FAILED';
  await notifyOps({
    eventType,
    sourceService: 'payments',
    entityId: String(order._id),
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    storeId: String(order.storeId || order.offerHubKey || ''),
    customerName: order.customerName,
    amount: order.totalBill,
    status: outcome,
    message: opts?.reason,
    metadata: { hubKey: String(order.offerHubKey || '') },
  });
}

async function notifyHubRiders(order: IOrder, title: string, body: string): Promise<void> {
  const hubKey = order.offerHubKey || DEFAULT_HUB_KEY;
  const { resolveWarehouseKey } = await import('../picker/picker.hub');

  // Base query: active riders. Filter by homeStoreId when the order has a matched store.
  const baseQuery: Record<string, unknown> = {
    status: 'ACTIVE',
    $or: [{ workforceRole: 'rider' }, { workforceRole: { $exists: false } }, { workforceRole: null }],
  };
  if (order.storeId) {
    baseQuery.homeStoreId = order.storeId;
  }

  const candidates = await PickerUser.find(baseQuery)
    .select('_id currentLocationId')
    .lean();

  const matched: mongoose.Types.ObjectId[] = [];
  for (const rider of candidates) {
    const raw = rider.currentLocationId ? String(rider.currentLocationId) : '';
    if (!raw || raw === hubKey) {
      matched.push(rider._id as mongoose.Types.ObjectId);
      continue;
    }
    const resolved = await resolveWarehouseKey(raw, { fallbackToDefault: false });
    if (resolved === hubKey) {
      matched.push(rider._id as mongoose.Types.ObjectId);
    }
  }

  if (!matched.length) return;
  await PickerNotification.insertMany(
    matched.map((riderId) => ({
      userId: riderId,
      type: 'order.handed_over',
      title,
      body,
      data: { orderId: String(order._id), orderNumber: order.orderNumber, hubKey },
      read: false,
    })),
  );
}

function customerNotificationCopy(
  status: string,
  orderNumber: string,
  note?: string,
): { title: string; body: string; type: string } | null {
  const num = orderNumber || 'your order';
  if (status === 'confirmed') {
    return { title: 'Order confirmed', body: `Order ${num} is confirmed and will be packed shortly.`, type: 'ORDER_CONFIRMED' };
  }
  if (status === 'getting-packed' && note === 'ready') {
    return { title: 'Order ready', body: `Order ${num} is packed and ready for delivery.`, type: 'ORDER_PACKED' };
  }
  if (status === 'getting-packed') {
    return { title: 'Picking started', body: `We have started packing order ${num}.`, type: 'ORDER_PACKED' };
  }
  if (status === 'on-the-way') {
    return { title: 'Out for delivery', body: `Order ${num} is on the way.`, type: 'ORDER_ON_WAY' };
  }
  if (status === 'arrived') {
    return { title: 'Rider arrived', body: `Your delivery partner has arrived with order ${num}.`, type: 'ORDER_ARRIVED' };
  }
  if (status === 'delivered') {
    return { title: 'Order delivered', body: `Order ${num} has been delivered.`, type: 'ORDER_DELIVERED' };
  }
  if (status === 'cancelled') {
    const custom = String(note || '').trim();
    return { title: 'Order cancelled', body: custom || `Order ${num} was cancelled.`, type: 'ORDER_CANCELLED' };
  }
  if (status === 'accepted') {
    return { title: 'Rider assigned', body: `A rider has been assigned to order ${num}.`, type: 'ORDER_ON_WAY' };
  }
  return null;
}

export async function attachTrackingDetails(
  order: Record<string, unknown>,
  formatted: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  formatted.riderStage = order.riderStage || null;
  formatted.bagCode = order.bagCode || null;
  formatted.pickerId = order.pickerId ? String(order.pickerId) : null;
  formatted.offerHubKey = order.offerHubKey || null;
  formatted.dispatchBay = order.dispatchBay || null;

  const pickerId = order.pickerId
    ? String(order.pickerId)
    : order.riderId && mongoose.isValidObjectId(String(order.riderId))
      ? String(order.riderId)
      : '';
  if (pickerId && mongoose.isValidObjectId(pickerId)) {
    const rider = (await PickerUser.findById(pickerId)
      .select('name phone phoneIsPlaceholder altPhone photoUri ratingSum ratingCount vehicleType vehicleRegistrationNumber')
      .lean()) as {
      name?: string;
      phone?: string;
      phoneIsPlaceholder?: boolean;
      altPhone?: string;
      photoUri?: string;
      ratingSum?: number;
      ratingCount?: number;
      vehicleType?: string;
      vehicleRegistrationNumber?: string;
    } | null;

    if (rider) {
      const ratingCount = Number(rider.ratingCount) || 0;
      formatted.deliveryPartner = {
        id: pickerId,
        name: rider.name || 'Delivery partner',
        phone: (rider.phoneIsPlaceholder ? null : rider.phone) || rider.altPhone || null,
        photoUri: rider.photoUri || null,
        vehicleType: rider.vehicleType || null,
        vehicleNumber: rider.vehicleRegistrationNumber || null,
        rating: ratingCount > 0 ? Math.round((Number(rider.ratingSum || 0) / ratingCount) * 10) / 10 : null,
      };
    }

    const ping = await PickerLocationPing.findOne({
      $or: [{ orderId: order._id }, { pickerId: new mongoose.Types.ObjectId(pickerId) }],
    })
      .sort({ recordedAt: -1 })
      .lean();
    if (ping) {
      formatted.riderLocation = {
        latitude: ping.latitude,
        longitude: ping.longitude,
        accuracy: ping.accuracy ?? null,
        heading: ping.heading ?? null,
        recordedAt: ping.recordedAt,
      };
    }
  }

  return formatted;
}

/** Push the latest rider fix to the customer watching this order. */
export async function broadcastRiderGps(
  pickerId: string,
  latitude: number,
  longitude: number,
  orderId?: string | null,
  heading?: number | null,
): Promise<void> {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
  let id = orderId && mongoose.isValidObjectId(orderId) ? String(orderId) : '';
  let userId: string | null = null;
  if (id) {
    const order = await Order.findById(id).select('userId status').lean();
    if (!order || order.status === 'delivered' || order.status === 'cancelled') return;
    userId = order.userId ? String(order.userId) : null;
  } else if (mongoose.isValidObjectId(pickerId)) {
    const order = await Order.findOne({
      pickerId: new mongoose.Types.ObjectId(pickerId),
      status: { $in: ['confirmed', 'getting-packed', 'on-the-way', 'arrived'] },
    })
      .sort({ updatedAt: -1 })
      .select('_id userId')
      .lean();
    if (!order) return;
    id = String(order._id);
    userId = order.userId ? String(order.userId) : null;
  }
  if (!id) return;
  orderRealtime.emitRiderGps({ orderId: id, userId, latitude, longitude, heading });
}

export async function notifyRiderAccepted(order: IOrder): Promise<void> {
  eventBus.emit(EVENT_TYPES.ORDER_RIDER_ACCEPTED, {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    userId: String(order.userId),
    pickerId: String(order.pickerId || ''),
    hubKey: order.offerHubKey || DEFAULT_HUB_KEY,
    offerHubKey: order.offerHubKey || DEFAULT_HUB_KEY,
    dispatchBay: order.dispatchBay || null,
    status: order.status,
    riderStage: order.riderStage,
  });
  fireAndForget('notify-rider-accepted', () =>
    notifyCustomerOrderLifecycle(order, 'accepted', { actor: 'rider' }),
  );
}

export async function notifyOutForDelivery(order: IOrder): Promise<void> {
  eventBus.emit(EVENT_TYPES.ORDER_OUT_FOR_DELIVERY, {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    userId: String(order.userId),
    hubKey: order.offerHubKey || DEFAULT_HUB_KEY,
    offerHubKey: order.offerHubKey || DEFAULT_HUB_KEY,
    status: 'on-the-way',
    riderStage: order.riderStage,
  });
  fireAndForget('notify-ofd', () =>
    notifyCustomerOrderLifecycle(order, 'on-the-way', { actor: 'rider' }),
  );
}

export async function notifyDelivered(order: IOrder): Promise<void> {
  eventBus.emit(EVENT_TYPES.ORDER_DELIVERED, {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    userId: String(order.userId),
    status: 'delivered',
  });
  fireAndForget('consume-inventory', () => consumeInventoryForDeliveredOrder(order));
  fireAndForget('notify-delivered', () =>
    notifyCustomerOrderLifecycle(order, 'delivered', { actor: 'rider' }),
  );
}

export async function resolveHhdHub(userId?: string | null): Promise<string | null> {
  if (!userId || !mongoose.isValidObjectId(userId)) return null;
  const user = await HHDUser.findById(userId).select('warehouse darkstore').lean();
  return (user?.warehouse || user?.darkstore || null) as string | null;
}
