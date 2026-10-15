import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import { Order, type IOrder } from '../orders/order.model';
import { Product } from '../products/products.model';
import { CustomerUser } from '../auth/auth.model';
import { DarkStore } from '../store/dark-store.model';
import { Store } from '../store/store.model';
import { PickerUser } from '../picker/picker.models';
import { StoreInventory } from '../products/store-inventory.model';
import { notifyCustomerOrderLifecycle } from '../orders/fulfillment.service';
import {
  BULK_PAYMENT_METHODS,
  BULK_SLOTS,
  type CancelBulkOrderInput,
  type CreateBulkOrderInput,
  type UpdateBulkOrderInput,
} from './bulk-order.validation';

export const BULK_ORDER_STAGES = [
  'Order Created',
  'Payment Confirmed',
  'Processing',
  'Picking',
  'Packed',
  'Ready for Delivery',
  'Rider Assigned',
  'Out for Delivery',
  'Delivered',
] as const;

export type BulkOrderStatus = 'Pending' | 'Processing' | 'Ready for Delivery' | 'Out for Delivery' | 'Delivered' | 'Cancelled';
export type BulkPaymentStatus = 'Paid' | 'Pending' | 'Partially paid' | 'Refunded' | 'Failed';

const STATUS_STAGE: Partial<Record<BulkOrderStatus, number>> = {
  Pending: 0,
  Processing: 2,
  'Ready for Delivery': 5,
  'Out for Delivery': 7,
  Delivered: 8,
};

const PAYMENT_LABELS = new Set<BulkPaymentStatus>(['Paid', 'Pending', 'Partially paid', 'Refunded', 'Failed']);

/** Edits are allowed until picking starts (stage 3). */
const LAST_EDITABLE_STAGE = 2;
/** Cancelling is allowed until the consignment leaves the store (stage 7). */
const LAST_CANCELLABLE_STAGE = 6;

export interface BulkOrderView {
  id: string;
  storeId: string;
  deliveryDay: string;
  updatedAt: string;
  canEdit: boolean;
  canCancel: boolean;
  batchId?: string;
  hold?: { reason: string; note: string; by: string; at: string };
  cancellationReason?: string;
  stockReserved: boolean;
  business: string;
  contactName: string;
  phone: string;
  email: string;
  address: string;
  store: string;
  orderDate: string;
  deliveryDate: string;
  slot: string;
  items: Array<{ product: string; sku: string; qty: number; unitPrice: number }>;
  discount: number;
  deliveryCharge: number;
  taxRate: number;
  paymentStatus: BulkPaymentStatus;
  paymentMethod: string;
  status: BulkOrderStatus;
  stage: number;
  picker?: string;
  rider?: string;
  history: Array<{ stage: string; at: string; by: string; note?: string }>;
  customerId: string;
  orderId: string;
}

function digits(value: string): string {
  return value.replace(/\D/g, '');
}

function statusForStage(stage: number): BulkOrderStatus {
  if (stage >= 8) return 'Delivered';
  if (stage >= 7) return 'Out for Delivery';
  if (stage >= 5) return 'Ready for Delivery';
  if (stage >= 2) return 'Processing';
  return 'Pending';
}

function customerStatusForStage(stage: number, cancelled: boolean): IOrder['status'] {
  if (cancelled) return 'cancelled';
  if (stage >= 8) return 'delivered';
  if (stage >= 7) return 'on-the-way';
  if (stage >= 3) return 'getting-packed';
  if (stage >= 1) return 'confirmed';
  return 'pending';
}

function paymentEnum(label: BulkPaymentStatus): IOrder['paymentStatus'] {
  if (label === 'Paid' || label === 'Refunded') return 'paid';
  if (label === 'Failed') return 'failed';
  return 'pending';
}

function methodType(raw: string): 'card' | 'upi' | 'cash' | 'wallet' | 'digital' {
  const s = raw.toLowerCase();
  if (s.includes('upi')) return 'upi';
  if (s.includes('card')) return 'card';
  if (s.includes('wallet')) return 'wallet';
  if (s.includes('cash') || s.includes('cod')) return 'cash';
  return 'digital';
}

/**
 * `Order.storeId` refs `Store`, but bulk orders are fulfilled by dark stores (older ones by
 * stores), so labels are resolved from both collections instead of via populate.
 */
async function storeLabels(orders: IOrder[]): Promise<Map<string, string>> {
  const ids = [...new Set(orders.map((o) => (o.storeId ? String(o.storeId) : '')).filter((v) => mongoose.isValidObjectId(v)))];
  if (!ids.length) return new Map();
  const [dark, legacy] = await Promise.all([
    DarkStore.find({ _id: { $in: ids } }).select('code name').lean(),
    Store.find({ _id: { $in: ids } }).select('code name').lean(),
  ]);
  const labels = new Map<string, string>();
  for (const s of [...legacy, ...dark]) labels.set(String(s._id), s.code || s.name || '');
  return labels;
}

async function shape(order: IOrder): Promise<BulkOrderView> {
  return view(order, await storeLabels([order]));
}

function view(order: IOrder & { createdAt?: Date }, labels?: Map<string, string>): BulkOrderView {
  const admin = order.adminFulfillment;
  const stage = admin?.stage ?? 0;
  const cancelled = order.status === 'cancelled';
  const items = (order.items as Array<Record<string, unknown>>).map((item) => ({
    product: String(item.productName ?? ''),
    sku: String(item.variantId || item.hsnCode || ''),
    qty: Number(item.quantity) || 0,
    unitPrice: Number(item.price) || 0,
  }));
  const taxable = Math.max(order.itemTotal - order.discount, 0);
  const taxRate = taxable > 0 ? order.totalTax / taxable : 0;
  const history = (order.timeline as Array<Record<string, unknown>>).map((event) => ({
    stage: String(event.note || event.status || ''),
    at: new Date(String(event.timestamp || order.createdAt || new Date())).toISOString(),
    by: String(event.actor || ''),
  }));
  const storeId = order.storeId ? String(order.storeId) : '';
  const storeLabel = labels?.get(storeId) ?? '';
  const delivery = order.estimatedDelivery ?? order.createdAt ?? new Date();
  const closed = cancelled || order.status === 'delivered';
  return {
    id: order.orderNumber,
    storeId,
    deliveryDay: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(delivery)),
    updatedAt: new Date((order as IOrder & { updatedAt?: Date }).updatedAt ?? order.createdAt ?? Date.now()).toISOString(),
    canEdit: !closed && !order.bulkBatchId && stage <= LAST_EDITABLE_STAGE,
    canCancel: !closed && !order.bulkBatchId && stage <= LAST_CANCELLABLE_STAGE,
    batchId: order.bulkBatchId || undefined,
    hold: order.bulkHold ? { reason: order.bulkHold.reason, note: order.bulkHold.note, by: order.bulkHold.by, at: new Date(order.bulkHold.at).toISOString() } : undefined,
    cancellationReason: cancelled ? order.cancellationReason || undefined : undefined,
    stockReserved: Boolean(order.bulkStockReserved),
    business: admin?.displayName || order.customerName,
    contactName: order.customerName,
    phone: order.customerPhone,
    email: admin?.contactEmail || '',
    address: admin?.addressText || order.deliveryAddress?.line1 || '',
    store: storeLabel,
    orderDate: new Date(order.createdAt ?? Date.now()).toISOString(),
    deliveryDate: (order.estimatedDelivery ?? order.createdAt ?? new Date()).toISOString(),
    slot: admin?.slot || order.deliverySlotLabel || '',
    items,
    discount: order.discount,
    deliveryCharge: order.deliveryFee,
    taxRate,
    paymentStatus: (admin?.paymentLabel as BulkPaymentStatus) || 'Pending',
    paymentMethod: order.paymentMethod?.displayLabel || order.paymentMethod?.methodType || '',
    status: cancelled ? 'Cancelled' : statusForStage(stage),
    stage,
    picker: admin?.pickerName || undefined,
    rider: admin?.riderName || order.riderId || undefined,
    history,
    customerId: String(order.userId),
    orderId: String(order._id),
  };
}

async function findBulk(id: string): Promise<IOrder> {
  const order = await Order.findOne({ orderNumber: id, deliveryType: 'bulk' });
  if (!order) throw AppError.notFound('Bulk order', id);
  return order;
}

function assertNotHeld(order: IOrder, action: string) {
  if (order.bulkHold) throw AppError.conflict(`${order.orderNumber} is on hold (${order.bulkHold.reason.replace(/_/g, ' ')}). Release the hold to ${action}.`, 'ORDER_ON_HOLD');
}

function assertNotOnBatch(order: IOrder, action: string) {
  if (order.bulkBatchId) throw AppError.conflict(`${order.orderNumber} is on batch ${order.bulkBatchId}. Remove it from the batch to ${action}.`, 'ON_BATCH');
}

async function commit(order: IOrder, expectedStage: number): Promise<IOrder> {
  const patch = {
    status: order.status,
    timeline: order.timeline,
    adminFulfillment: order.adminFulfillment,
    paymentStatus: order.paymentStatus,
    refundStatus: order.refundStatus,
    refundAmount: order.refundAmount,
    pickerId: order.pickerId,
    riderId: order.riderId,
    riderStage: order.riderStage,
    assignedAt: order.assignedAt,
    riderReassignmentCount: order.riderReassignmentCount,
    deliveredAt: order.deliveredAt,
    cancellationReason: order.cancellationReason,
  };
  // Match both explicit stage and legacy docs that never wrote adminFulfillment.stage.
  const stageMatch =
    expectedStage === 0
      ? {
          $or: [
            { 'adminFulfillment.stage': 0 },
            { 'adminFulfillment.stage': { $exists: false } },
            { adminFulfillment: { $exists: false } },
          ],
        }
      : { 'adminFulfillment.stage': expectedStage };
  const saved = await Order.findOneAndUpdate(
    { _id: order._id, deliveryType: 'bulk', ...stageMatch },
    { $set: patch },
    { new: true },
  );
  if (!saved) throw AppError.conflict('This bulk order was updated by someone else. Reload and try again.', 'CONCURRENT_UPDATE');
  const fresh = await Order.findById(saved._id);
  if (!fresh) throw AppError.notFound('Bulk order', String(order.orderNumber));
  return fresh;
}

function pushStage(order: IOrder, from: number, to: number, by: string, note?: string, customerStatus?: IOrder['status']) {
  const now = new Date();
  for (let s = from + 1; s <= to; s++) {
    order.timeline.push({
      status: customerStatusForStage(s, false),
      timestamp: now,
      note: s === to && note ? `${BULK_ORDER_STAGES[s]} · ${note}` : BULK_ORDER_STAGES[s],
      actor: by,
    });
  }
  order.adminFulfillment = { ...(order.adminFulfillment ?? emptyAdmin()), stage: to };
  order.status = customerStatus ?? customerStatusForStage(to, false);
  if (to >= 8) order.deliveredAt = now;
}

function emptyAdmin() {
  return { stage: 0, paymentLabel: 'Pending', slot: '', contactEmail: '', displayName: '', pickerName: '', riderName: '', addressText: '' };
}

/** Active SKUs; with a store, only those it stocks plus the units still free to reserve. */
export async function listProducts(storeId?: string) {
  const filter: Record<string, unknown> = { sku: { $exists: true, $nin: ['', null] }, isActive: true };
  let free: Map<string, number> | null = null;
  if (storeId && mongoose.isValidObjectId(storeId)) {
    const rows = await StoreInventory.find({ storeId }).select('productId quantity reservedQty').lean();
    free = new Map(rows.map((r) => [String(r.productId), Math.max(0, (r.quantity || 0) - (r.reservedQty || 0))]));
    filter._id = { $in: rows.map((r) => r.productId) };
  }
  const products = await Product.find(filter).select('name sku price gstRate taxPercent').sort({ name: 1 }).limit(500).lean();
  return products
    .map((p) => ({
      product: p.name,
      sku: p.sku,
      unitPrice: p.price,
      gstRate: p.gstRate || p.taxPercent || 0,
      available: free ? free.get(String(p._id)) ?? 0 : null,
    }));
}

export async function bulkOrderOptions() {
  const stores = await DarkStore.find({ isActive: true }).sort({ code: 1 }).select('name code').lean();
  return {
    stores: stores.map((s) => ({ id: String(s._id), code: s.code, name: s.name })),
    slots: [...BULK_SLOTS],
    paymentMethods: [...BULK_PAYMENT_METHODS],
  };
}

type ReserveLine = { productId: mongoose.Types.ObjectId; qty: number; sku: string; name: string };

/** Hold units for every line or none: a short line undoes the ones already held. */
async function reserveLines(storeId: mongoose.Types.ObjectId, lines: ReserveLine[]): Promise<void> {
  const held: ReserveLine[] = [];
  for (const line of lines) {
    const res = await StoreInventory.updateOne(
      { storeId, productId: line.productId, $expr: { $gte: [{ $subtract: ['$quantity', { $ifNull: ['$reservedQty', 0] }] }, line.qty] } },
      { $inc: { reservedQty: line.qty } },
    );
    if (res.modifiedCount !== 1) {
      await releaseLines(storeId, held);
      const row = await StoreInventory.findOne({ storeId, productId: line.productId }).select('quantity reservedQty').lean();
      const free = row ? Math.max(0, (row.quantity || 0) - (row.reservedQty || 0)) : 0;
      throw new AppError(
        row ? `Only ${free} units of ${line.name} are free at this store` : `${line.name} is not stocked at this store`,
        409,
        'INSUFFICIENT_STOCK',
        [{ field: 'items', message: `${line.sku}: ${free} available` }],
      );
    }
    held.push(line);
  }
}

async function releaseLines(storeId: mongoose.Types.ObjectId, lines: ReserveLine[]): Promise<void> {
  for (const line of lines) {
    await StoreInventory.updateOne({ storeId, productId: line.productId }, [
      { $set: { reservedQty: { $max: [0, { $subtract: [{ $ifNull: ['$reservedQty', 0] }, line.qty] }] } } },
    ]);
  }
}

function reservedLinesOf(order: IOrder): ReserveLine[] {
  return (order.items as Array<Record<string, unknown>>)
    .filter((i) => i.productId && mongoose.isValidObjectId(String(i.productId)))
    .map((i) => ({
      productId: new mongoose.Types.ObjectId(String(i.productId)),
      qty: Math.max(0, Math.floor(Number(i.quantity) || 0)),
      sku: String(i.variantId || ''),
      name: String(i.productName || ''),
    }));
}

function storeObjectId(order: IOrder): mongoose.Types.ObjectId | null {
  const ref = order.storeId as unknown as { _id?: mongoose.Types.ObjectId } | mongoose.Types.ObjectId | undefined;
  if (!ref) return null;
  return (ref as { _id?: mongoose.Types.ObjectId })._id ?? (ref as mongoose.Types.ObjectId);
}

/** Priced order lines from catalogue SKUs. */
async function priceLines(input: Array<{ sku: string; qty: number }>) {
  const skus = input.map((l) => l.sku);
  const products = await Product.find({ sku: { $in: skus }, isActive: true });
  const bySku = new Map(products.map((p) => [String(p.sku).toUpperCase(), p]));
  const items = [];
  const reserve: ReserveLine[] = [];
  let itemTotal = 0;
  let totalTax = 0;
  for (const line of input) {
    const product = bySku.get(line.sku.toUpperCase());
    if (!product) {
      throw AppError.badRequest(`Unknown or inactive SKU ${line.sku}`, [{ field: 'items', message: `${line.sku} is not available` }]);
    }
    const raw = product.gstRate || product.taxPercent || 0;
    const rate = raw > 1 ? raw / 100 : raw;
    const lineTax = Math.round(product.price * line.qty * rate);
    itemTotal += product.price * line.qty;
    totalTax += lineTax;
    items.push({
      productId: product._id,
      productName: product.name,
      variantId: product.sku,
      quantity: line.qty,
      price: product.price,
      hsnCode: product.hsnCode || '',
      gstRate: product.gstRate || product.taxPercent || 0,
      taxAmount: lineTax,
      itemStatus: 'pending' as const,
    });
    reserve.push({ productId: product._id as mongoose.Types.ObjectId, qty: line.qty, sku: product.sku, name: product.name });
  }
  return { items, reserve, itemTotal, totalTax };
}

function deliveryInstant(day: string): Date {
  return new Date(`${day}T08:00:00+05:30`);
}

export async function listBulkOrders(query: {
  q?: string;
  status?: string;
  paymentStatus?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}) {
  const filter: Record<string, unknown> = { deliveryType: 'bulk' };
  if (query.from || query.to) {
    filter.createdAt = {
      ...(query.from ? { $gte: new Date(query.from) } : {}),
      ...(query.to ? { $lte: new Date(query.to) } : {}),
    };
  }
  if (query.paymentStatus) {
    if (!PAYMENT_LABELS.has(query.paymentStatus as BulkPaymentStatus)) {
      throw AppError.badRequest('Invalid payment status');
    }
    filter['adminFulfillment.paymentLabel'] = query.paymentStatus;
  }
  const page = Math.max(1, query.page || 1);
  const pageSize = Math.min(200, Math.max(1, query.pageSize || 25));
  const [docs, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize),
    Order.countDocuments(filter),
  ]);
  const labels = await storeLabels(docs);
  let items = docs.map((doc) => view(doc, labels));
  if (query.status) {
    items = items.filter((o) => o.status === query.status);
  }
  if (query.q) {
    const q = query.q.toLowerCase();
    items = items.filter((o) => [o.id, o.business, o.contactName, o.phone, o.status].join(' ').toLowerCase().includes(q));
  }
  return { items, total: query.status || query.q ? items.length : total, page, pageSize };
}

export async function getBulkOrder(id: string): Promise<BulkOrderView> {
  return shape(await findBulk(id));
}

async function resolveDarkStore(id: string): Promise<{ id: mongoose.Types.ObjectId; code: string; label: string }> {
  const dark = mongoose.isValidObjectId(id) ? await DarkStore.findOne({ _id: id, isActive: true }).select('code name').lean() : null;
  if (!dark) throw AppError.badRequest('Store was not found or is inactive', [{ field: 'storeId', message: 'Choose an active dark store' }]);
  return { id: dark._id as mongoose.Types.ObjectId, code: dark.code, label: dark.code || dark.name };
}

async function nextBulkOrderNumber(): Promise<string> {
  const latest = await Order.findOne({ deliveryType: 'bulk', orderNumber: /^BLK-\d+$/ })
    .sort({ orderNumber: -1 })
    .select('orderNumber')
    .lean();
  const prev = Number(String(latest?.orderNumber ?? 'BLK-4400').replace(/\D/g, '')) || 4400;
  return `BLK-${prev + 1}`;
}

export async function createBulkOrder(input: CreateBulkOrderInput, by: string): Promise<BulkOrderView> {
  const customer = await CustomerUser.findOne({
    $or: [
      { phoneNumber: input.phone },
      { phoneNumber: `+91${input.phone}` },
      ...(input.email ? [{ email: input.email }] : []),
    ],
  });
  if (!customer) {
    throw AppError.badRequest('No customer account matches this phone or email', [{ field: 'phone', message: 'Register the client as a customer first' }]);
  }
  if (customer.status !== 'active') {
    throw AppError.badRequest('Customer is not active', [{ field: 'phone', message: 'Customer account is blocked or inactive' }]);
  }

  const store = await resolveDarkStore(input.storeId);
  const { items, reserve, itemTotal, totalTax } = await priceLines(input.items);
  await reserveLines(store.id, reserve);

  const now = new Date();
  let order: IOrder | null = null;
  for (let attempt = 0; attempt < 3 && !order; attempt++) {
    try {
      order = await Order.create({
        userId: customer._id,
        orderNumber: await nextBulkOrderNumber(),
        items,
        status: 'pending',
        timeline: [{ status: 'pending', timestamp: now, note: 'Order Created', actor: by }],
        customerName: input.contactName,
        customerPhone: input.phone,
        deliveryAddress: { line1: input.address },
        deliveryMode: 'scheduled',
        deliverySlotLabel: input.slot,
        estimatedDelivery: deliveryInstant(input.deliveryDate),
        paymentMethod: {
          methodType: methodType(input.paymentMethod),
          instrument: input.paymentMethod,
          displayLabel: input.paymentMethod,
          paymentMode: input.paymentMethod,
        },
        paymentStatus: 'pending',
        itemTotal,
        totalTax,
        deliveryFee: 0,
        discount: 0,
        totalBill: itemTotal + totalTax,
        storeId: store.id,
        offerHubKey: store.code,
        deliveryType: 'bulk',
        bulkStockReserved: true,
        adminFulfillment: {
          stage: 0,
          paymentLabel: 'Pending',
          slot: input.slot,
          contactEmail: input.email || customer.email || '',
          displayName: input.business,
          pickerName: '',
          riderName: '',
          addressText: input.address,
        },
      });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000 || attempt === 2) {
        await releaseLines(store.id, reserve);
        throw err;
      }
    }
  }

  await recordAuditLog({
    module: 'bulk-orders',
    action: 'bulk_order_create',
    entityType: 'BulkOrder',
    entityId: order!.orderNumber,
    details: { by, customerId: String(customer._id), storeId: String(store.id), lines: reserve.length, totalBill: itemTotal + totalTax },
  });
  const shaped = view(order!);
  shaped.store = store.label;
  return shaped;
}

/** Edit client details, delivery and lines until picking starts; re-reserves stock when lines change. */
export async function updateBulkOrder(id: string, input: UpdateBulkOrderInput, by: string): Promise<BulkOrderView> {
  const order = await findBulk(id);
  const stage = order.adminFulfillment?.stage ?? 0;
  if (order.status === 'cancelled' || order.status === 'delivered') throw AppError.conflict(`${id} is ${order.status}`, 'RECORD_CLOSED');
  if (stage > LAST_EDITABLE_STAGE) throw AppError.conflict(`${id} is already in picking; it can no longer be edited`, 'ORDER_LOCKED');
  assertNotOnBatch(order, 'edit it');
  const updatedAt = (order as IOrder & { updatedAt?: Date }).updatedAt;
  if (!updatedAt || updatedAt.toISOString() !== new Date(input.updatedAt).toISOString()) {
    throw AppError.conflict('This bulk order was updated by someone else. Reload and try again.', 'CONCURRENT_UPDATE');
  }

  const current = view(order);
  const before: Record<string, unknown> = {
    business: current.business,
    contactName: current.contactName,
    email: current.email,
    address: current.address,
    deliveryDate: current.deliveryDay,
    slot: current.slot,
    paymentMethod: current.paymentMethod,
    items: current.items.map((i) => ({ sku: i.sku, qty: i.qty })),
  };
  const after: Record<string, unknown> = {};
  for (const key of Object.keys(before)) {
    const v = (input as Record<string, unknown>)[key];
    if (v !== undefined) after[key] = key === 'items' ? (v as Array<{ sku: string; qty: number }>).map((l) => ({ sku: l.sku.toUpperCase(), qty: l.qty })) : v;
  }
  if (after.items) before.items = (before.items as Array<{ sku: string; qty: number }>).map((l) => ({ sku: l.sku.toUpperCase(), qty: l.qty }));
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [key, to] of Object.entries(after)) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(to ?? null)) changes[key] = { from: before[key] ?? null, to };
  }
  if (!Object.keys(changes).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

  const storeId = storeObjectId(order);
  const $set: Record<string, unknown> = {};
  let newReserve: ReserveLine[] | null = null;
  const oldReserve = order.bulkStockReserved && storeId ? reservedLinesOf(order) : [];
  if (changes.items) {
    if (!storeId) throw AppError.conflict('Order has no fulfilling store', 'STORE_REQUIRED');
    const priced = await priceLines(input.items!);
    await releaseLines(storeId, oldReserve);
    try {
      await reserveLines(storeId, priced.reserve);
    } catch (err) {
      await reserveLines(storeId, oldReserve).catch(() => undefined);
      throw err;
    }
    newReserve = priced.reserve;
    Object.assign($set, {
      items: priced.items,
      itemTotal: priced.itemTotal,
      totalTax: priced.totalTax,
      totalBill: Math.max(0, priced.itemTotal + priced.totalTax + (order.deliveryFee || 0) - (order.discount || 0)),
      bulkStockReserved: true,
    });
  }
  if (changes.business) $set['adminFulfillment.displayName'] = input.business;
  if (changes.contactName) $set.customerName = input.contactName;
  if (changes.email) $set['adminFulfillment.contactEmail'] = input.email || '';
  if (changes.address) {
    $set['adminFulfillment.addressText'] = input.address;
    $set['deliveryAddress.line1'] = input.address;
  }
  if (changes.deliveryDate) $set.estimatedDelivery = deliveryInstant(input.deliveryDate!);
  if (changes.slot) {
    $set['adminFulfillment.slot'] = input.slot;
    $set.deliverySlotLabel = input.slot;
  }
  if (changes.paymentMethod) {
    $set.paymentMethod = {
      ...(order.paymentMethod ?? {}),
      methodType: methodType(input.paymentMethod!),
      instrument: input.paymentMethod,
      displayLabel: input.paymentMethod,
      paymentMode: input.paymentMethod,
    };
  }

  const saved = await Order.findOneAndUpdate(
    { _id: order._id, updatedAt, status: order.status },
    {
      $set,
      $push: { timeline: { status: order.status, timestamp: new Date(), note: `Order edited · ${Object.keys(changes).join(', ')}`, actor: by } },
    },
    { new: true },
  );
  if (!saved) {
    if (newReserve && storeId) {
      await releaseLines(storeId, newReserve);
      await reserveLines(storeId, oldReserve).catch(() => undefined);
    }
    throw AppError.conflict('This bulk order was updated by someone else. Reload and try again.', 'CONCURRENT_UPDATE');
  }
  await recordAuditLog({
    module: 'bulk-orders',
    action: 'bulk_order_update',
    entityType: 'BulkOrder',
    entityId: id,
    details: { by, changes },
  });
  return shape((await Order.findById(saved._id))!);
}

export async function setBulkStatus(id: string, status: BulkOrderStatus, by: string, note?: string): Promise<BulkOrderView> {
  const order = await findBulk(id);
  const stage = order.adminFulfillment?.stage ?? 0;
  if (order.status === 'cancelled') throw AppError.conflict(`${id} is cancelled`, 'RECORD_CLOSED');
  if (status === 'Cancelled') {
    throw AppError.badRequest('Use the cancel action with a reason to cancel a bulk order', [{ field: 'status', message: 'Cancel separately' }]);
  }
  const target = STATUS_STAGE[status];
  if (target == null) throw AppError.badRequest(`Unsupported status ${status}`);
  assertNotHeld(order, 'move it forward');
  if (target >= 7 && order.bulkBatchId) {
    throw AppError.conflict(`${id} leaves with batch ${order.bulkBatchId}; dispatch the batch instead`, 'ON_BATCH');
  }
  if (target < stage) throw AppError.conflict(`${id} is already past "${status}"`, 'STATUS_BACKWARD');
  if (target >= 7 && !order.riderId && !order.adminFulfillment?.riderName) {
    throw AppError.conflict('Assign a rider before dispatching', 'RIDER_REQUIRED');
  }
  if (target === stage) {
    throw AppError.conflict(`${id} is already "${status}"`, 'STATUS_UNCHANGED');
  }
  pushStage(order, stage, target, by, note);
  if (target >= 7) {
    order.riderStage = 'accepted';
    if (!order.assignedAt) order.assignedAt = new Date();
  }
  const saved = await commit(order, stage);
  await recordAuditLog({ module: 'delivery', action: 'bulk_order_status', entityType: 'BulkOrder', entityId: id, details: { by, status } });
  return shape(saved);
}

export async function setBulkPayment(id: string, paymentStatus: BulkPaymentStatus, by: string): Promise<BulkOrderView> {
  if (!PAYMENT_LABELS.has(paymentStatus)) throw AppError.badRequest('Invalid payment status');
  const order = await findBulk(id);
  if (order.status === 'cancelled' || order.status === 'delivered') {
    throw AppError.conflict(`${id} is ${order.status}`, 'RECORD_CLOSED');
  }
  const stage = order.adminFulfillment?.stage ?? 0;
  order.adminFulfillment = { ...(order.adminFulfillment ?? emptyAdmin()), paymentLabel: paymentStatus, stage };
  order.paymentStatus = paymentEnum(paymentStatus);
  if (paymentStatus === 'Refunded') {
    order.refundStatus = 'processed';
    order.refundAmount = order.totalBill;
  }
  if (paymentStatus === 'Paid' && stage < 1) pushStage(order, stage, 1, by, 'Payment confirmed');
  else {
    order.timeline.push({ status: order.status, timestamp: new Date(), note: `Payment marked ${paymentStatus.toLowerCase()}`, actor: by });
  }
  const saved = await commit(order, stage);
  await recordAuditLog({
    module: 'delivery',
    action: 'bulk_order_payment',
    entityType: 'BulkOrder',
    entityId: id,
    details: { by, paymentStatus },
  });
  return shape(saved);
}

async function findStaff(idOrName: string, role: 'picker' | 'rider') {
  const filter: Record<string, unknown> = { status: 'ACTIVE', workforceRole: role };
  if (mongoose.isValidObjectId(idOrName)) filter._id = idOrName;
  else filter.name = idOrName;
  const user = await PickerUser.findOne(filter);
  if (!user) {
    throw AppError.badRequest(`No active ${role} matches "${idOrName}"`, [
      { field: role === 'picker' ? 'pickerId' : 'riderId', message: `Invalid ${role}` },
    ]);
  }
  return user;
}

export async function assignBulkPicker(id: string, pickerId: string, by: string): Promise<BulkOrderView> {
  if (!pickerId) throw AppError.badRequest('pickerId is required', [{ field: 'pickerId', message: 'Required' }]);
  const order = await findBulk(id);
  if (order.status === 'cancelled' || order.status === 'delivered') throw AppError.conflict(`${id} is ${order.status}`, 'RECORD_CLOSED');
  assertNotHeld(order, 'assign a picker');
  const picker = await findStaff(pickerId, 'picker');
  const stage = order.adminFulfillment?.stage ?? 0;
  order.pickerId = picker._id;
  order.adminFulfillment = { ...(order.adminFulfillment ?? emptyAdmin()), stage, pickerName: picker.name || pickerId };
  if (stage === 2) pushStage(order, stage, 3, by, picker.name);
  else order.timeline.push({ status: order.status, timestamp: new Date(), note: 'Picker assigned', actor: by });
  const saved = await commit(order, stage);
  await recordAuditLog({
    module: 'delivery',
    action: 'bulk_order_assign_picker',
    entityType: 'BulkOrder',
    entityId: id,
    details: { by, pickerId: String(picker._id) },
  });
  return shape(saved);
}

export async function assignBulkRider(id: string, riderId: string, by: string): Promise<BulkOrderView> {
  if (!riderId) throw AppError.badRequest('riderId is required', [{ field: 'riderId', message: 'Required' }]);
  const order = await findBulk(id);
  if (order.status === 'cancelled' || order.status === 'delivered') throw AppError.conflict(`${id} is ${order.status}`, 'RECORD_CLOSED');
  assertNotHeld(order, 'assign a rider');
  assertNotOnBatch(order, 'assign a different rider');
  const rider = await findStaff(riderId, 'rider');
  const { assertRiderFreeForNewOrder } = await import('../picker/rider-lock');
  await assertRiderFreeForNewOrder(String(rider._id), String(order._id));
  const stage = order.adminFulfillment?.stage ?? 0;
  const previous = order.riderId;
  order.riderId = String(rider._id);
  order.assignedAt = new Date();
  order.riderStage = 'accepted';
  if (previous && previous !== order.riderId) order.riderReassignmentCount = (order.riderReassignmentCount || 0) + 1;
  order.adminFulfillment = { ...(order.adminFulfillment ?? emptyAdmin()), stage, riderName: rider.name || riderId };
  if (stage === 5) pushStage(order, stage, 6, by, rider.name);
  else order.timeline.push({ status: order.status, timestamp: new Date(), note: previous ? 'Rider reassigned' : 'Rider assigned', actor: by });
  const saved = await commit(order, stage);
  await recordAuditLog({
    module: 'delivery',
    action: 'bulk_order_assign_rider',
    entityType: 'BulkOrder',
    entityId: id,
    details: { by, riderId: String(rider._id) },
  });
  return shape(saved);
}

/** Cancel before dispatch: frees reserved stock, releases the rider and tells the customer. */
export async function cancelBulkOrder(id: string, input: CancelBulkOrderInput, by: string): Promise<BulkOrderView> {
  const order = await findBulk(id);
  if (order.status === 'cancelled') throw AppError.conflict(`${id} is already cancelled`, 'ALREADY_CANCELLED');
  if (order.status === 'delivered') throw AppError.conflict(`${id} is already delivered`, 'RECORD_CLOSED');
  const stage = order.adminFulfillment?.stage ?? 0;
  if (stage > LAST_CANCELLABLE_STAGE) {
    throw AppError.conflict(`${id} has left the store; raise a delivery exception instead`, 'ORDER_DISPATCHED');
  }
  assertNotOnBatch(order, 'cancel it');
  const previousStatus = order.status;
  order.status = 'cancelled';
  order.cancellationReason = input.reason;
  order.timeline.push({ status: 'cancelled', timestamp: new Date(), note: `Cancelled · ${input.reason}`, actor: by });
  const saved = await commit(order, stage);

  const storeId = storeObjectId(order);
  let releasedUnits = 0;
  if (order.bulkStockReserved && storeId) {
    const flipped = await Order.updateOne({ _id: order._id, bulkStockReserved: true }, { $set: { bulkStockReserved: false } });
    if (flipped.modifiedCount === 1) {
      const lines = reservedLinesOf(order);
      await releaseLines(storeId, lines);
      releasedUnits = lines.reduce((s, l) => s + l.qty, 0);
    }
  }
  const staffIds = [order.riderId, order.pickerId].filter((v) => v && mongoose.isValidObjectId(String(v))).map(String);
  if (staffIds.length) {
    await PickerUser.updateMany({ _id: { $in: staffIds }, activeOrderId: String(order._id) }, { $set: { activeOrderId: null } });
  }
  await notifyCustomerOrderLifecycle(saved, 'cancelled', { actor: by, note: input.reason }).catch(() => undefined);

  await recordAuditLog({
    module: 'bulk-orders',
    action: 'bulk_order_cancel',
    entityType: 'BulkOrder',
    entityId: id,
    severity: 'warning',
    details: { by, reason: input.reason, changes: { status: { from: previousStatus, to: 'cancelled' } }, stage, releasedUnits },
  });
  return shape((await Order.findById(order._id))!);
}
