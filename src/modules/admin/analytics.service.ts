import mongoose, { type PipelineStage } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Order } from '../orders/order.model';
import { Product } from '../products/products.model';
import { PickerAttendance, PickerUser } from '../picker/picker.models';
import { StoreInventory } from '../products/store-inventory.model';
import { Alert } from '../shared/shared.models';
import { ESCALATION_TARGETS, RESOLUTION_CODES } from './exception.validation';
import { DarkstoreDevice, HSDDeviceIssue } from '../darkstore/darkstore.models';
import { ProductionHSDDevice } from '../production/production.models';
import { HHDAssignOrder, HHDCompletedOrder, HHDScannedItem, HHDUser } from '../hhd/hhd.models';
import { COMPLETED_ORDER_STATUSES } from '../picker/picker.performance';
import { WDTransferRequest } from '../warehouse/warehouse.models';
import { emitOpsUpdate } from '../../services/realtime.service';
import { DarkStore } from '../store/dark-store.model';
import { Store } from '../store/store.model';
import { CustomerUser } from '../auth/auth.model';
import { startOfIstDay } from '../../utils/istDate';

export type Range = '24h' | '7d' | '30d' | '90d';

/** Order/inventory filter for a location-scoped caller (built by `applyStoreScope`); `{}` reads every store. */
export type StoreScope = { storeId?: unknown };

const isScoped = (scope: StoreScope): boolean => scope.storeId !== undefined;

const CHART_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

/** Cash the company has actually collected. Unsettled COD remains `cod_pending` until deposit. */
const paidRevenue = { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$totalBill', 0] };

function getDateRange(range?: string): { start: Date; end: Date } {
  const now = new Date();
  const start = new Date(now);
  switch (range) {
    case '7d':
      start.setDate(start.getDate() - 7);
      break;
    case '30d':
      start.setDate(start.getDate() - 30);
      break;
    case '90d':
      start.setDate(start.getDate() - 90);
      break;
    default:
      start.setHours(start.getHours() - 24);
  }
  return { start, end: now };
}

export async function getRealtimeMetrics(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range);
  const prevEnd = new Date(start);
  const prevStart = new Date(prevEnd.getTime() - (end.getTime() - start.getTime()));

  const [currentAgg, prevAgg, uniqueUsers] = await Promise.all([
    Order.aggregate([
      { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
      { $group: { _id: null, totalRevenue: { $sum: paidRevenue }, totalOrders: { $sum: 1 }, paidOrders: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, 1, 0] } } } },
      { $project: { _id: 0, totalRevenue: 1, totalOrders: 1, paidOrders: 1 } },
    ]),
    Order.aggregate([
      { $match: { ...scope, createdAt: { $gte: prevStart, $lt: prevEnd }, status: { $nin: ['cancelled'] } } },
      { $group: { _id: null, totalRevenue: { $sum: paidRevenue }, totalOrders: { $sum: 1 }, paidOrders: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, 1, 0] } } } },
      { $project: { _id: 0, totalRevenue: 1, totalOrders: 1, paidOrders: 1 } },
    ]),
    Order.distinct('userId', { ...scope, createdAt: { $gte: start, $lte: end } }),
  ]);

  const curr = currentAgg[0] || { totalRevenue: 0, totalOrders: 0, paidOrders: 0 };
  const prev = prevAgg[0] || { totalRevenue: 0, totalOrders: 0, paidOrders: 0 };

  const revenueGrowth = prev.totalRevenue > 0 ? Math.round(((curr.totalRevenue - prev.totalRevenue) / prev.totalRevenue) * 1000) / 10 : 0;
  const ordersGrowth = prev.totalOrders > 0 ? Math.round(((curr.totalOrders - prev.totalOrders) / prev.totalOrders) * 1000) / 10 : 0;
  const aov = curr.paidOrders > 0 ? Math.round(curr.totalRevenue / curr.paidOrders) : 0;

  return {
    totalRevenue: curr.totalRevenue,
    totalOrders: curr.totalOrders,
    activeUsers: uniqueUsers.length,
    conversionRate: 0,
    averageOrderValue: aov,
    revenueGrowth,
    ordersGrowth,
    usersGrowth: 0,
    /** Growth is reported as 0 when these are 0 — callers use them to tell "no history" from "flat". */
    previousTotalOrders: prev.totalOrders,
    previousTotalRevenue: prev.totalRevenue,
  };
}

/** Hours, days and months are bucketed on the business clock, not UTC. */
const BUSINESS_TZ = 'Asia/Kolkata';
const inTz = (date: string) => ({ date, timezone: BUSINESS_TZ });

export async function getTimeSeriesData(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range);
  const day = { year: { $year: inTz('$createdAt') }, month: { $month: inTz('$createdAt') }, day: { $dayOfMonth: inTz('$createdAt') } };
  const groupBy = range === '24h' || !range ? { ...day, hour: { $hour: inTz('$createdAt') } } : day;

  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    { $group: { _id: groupBy, revenue: { $sum: paidRevenue }, orders: { $sum: 1 }, users: { $addToSet: '$userId' } } },
    { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1, '_id.hour': 1 } },
    {
      $project: {
        timestamp: {
          $dateFromParts: {
            year: '$_id.year', month: '$_id.month', day: '$_id.day',
            hour: range === '24h' || !range ? '$_id.hour' : 0,
            timezone: BUSINESS_TZ,
          },
        },
        revenue: 1,
        orders: 1,
        users: { $size: '$users' },
      },
    },
    {
      $project: {
        timestamp: { $dateToString: { date: '$timestamp', format: '%Y-%m-%dT%H:%M:%S.000Z' } },
        revenue: 1,
        orders: 1,
        users: 1,
        conversionRate: { $literal: 0 },
      },
    },
  ];

  const result = await Order.aggregate(pipeline);
  return result.map((r) => ({ timestamp: r.timestamp, revenue: r.revenue, orders: r.orders, users: r.users, conversionRate: r.conversionRate }));
}

export async function getProductPerformance(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] }, paymentStatus: 'paid' } },
    { $unwind: '$items' },
    { $group: { _id: '$items.productId', totalRevenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } }, unitsSold: { $sum: '$items.quantity' } } },
    { $sort: { totalRevenue: -1 } },
    { $limit: 20 },
    { $lookup: { from: 'customer_products', localField: '_id', foreignField: '_id', as: 'product' } },
    { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: 'customer_categories', localField: 'product.categoryId', foreignField: '_id', as: 'cat' } },
    { $unwind: { path: '$cat', preserveNullAndEmptyArrays: true } },
    // Shelf stock lives per store; the catalogue's own stockQuantity is not maintained.
    {
      $lookup: {
        from: 'store_inventory',
        let: { pid: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$productId', '$$pid'] }, ...scope } },
          { $group: { _id: null, qty: { $sum: '$quantity' } } },
        ],
        as: 'stock',
      },
    },
    {
      $project: {
        id: { $toString: '$_id' },
        name: { $ifNull: ['$product.name', 'Unknown'] },
        sku: { $ifNull: ['$product.sku', ''] },
        category: { $ifNull: ['$cat.name', 'Uncategorized'] },
        totalRevenue: 1,
        unitsSold: 1,
        averagePrice: { $cond: [{ $gt: ['$unitsSold', 0] }, { $round: [{ $divide: ['$totalRevenue', '$unitsSold'] }, 0] }, 0] },
        stockLevel: { $ifNull: [{ $first: '$stock.qty' }, { $ifNull: ['$product.stockQuantity', 0] }] },
      },
    },
    { $sort: { totalRevenue: -1 } },
    { $addFields: { growthRate: 0 } },
  ];

  const result = await Order.aggregate(pipeline);
  return result.map((r) => ({
    id: r.id, name: r.name, sku: r.sku, category: r.category, totalRevenue: r.totalRevenue,
    unitsSold: r.unitsSold, averagePrice: r.averagePrice, growthRate: r.growthRate, stockLevel: r.stockLevel,
  }));
}

export async function getCategoryAnalytics(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] }, paymentStatus: 'paid' } },
    { $unwind: '$items' },
    { $lookup: { from: 'customer_products', localField: 'items.productId', foreignField: '_id', as: 'prod' } },
    { $unwind: { path: '$prod', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: 'customer_categories', localField: 'prod.categoryId', foreignField: '_id', as: 'cat' } },
    { $unwind: { path: '$cat', preserveNullAndEmptyArrays: true } },
    { $group: { _id: { $ifNull: ['$cat.name', 'Uncategorized'] }, revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } }, orders: { $sum: 1 } } },
    { $sort: { revenue: -1 } },
  ];

  const result = await Order.aggregate(pipeline);
  const totalRev = result.reduce((s, r) => s + r.revenue, 0);
  return result.map((r) => ({
    category: r._id || 'Uncategorized',
    revenue: r.revenue,
    orders: r.orders,
    averageOrderValue: r.orders > 0 ? Math.round(r.revenue / r.orders) : 0,
    percentageOfTotal: totalRev > 0 ? Math.round((r.revenue / totalRev) * 1000) / 10 : 0,
    growthRate: 0,
  }));
}

/** Minutes from order placement to doorstep, for delivered orders that recorded both times. */
const deliveryMinutes = {
  $cond: [
    { $and: [{ $eq: ['$status', 'delivered'] }, { $ne: [{ $ifNull: ['$deliveredAt', null] }, null] }] },
    { $divide: [{ $subtract: ['$deliveredAt', '$createdAt'] }, 60000] },
    null,
  ],
};

export async function getRegionalPerformance(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    {
      $group: {
        _id: { $ifNull: ['$deliveryAddress.city', 'Unknown'] },
        revenue: { $sum: paidRevenue },
        orders: { $sum: 1 },
        users: { $addToSet: '$userId' },
        deliveryMinutes: { $avg: deliveryMinutes },
      },
    },
    { $project: { city: '$_id', revenue: 1, orders: 1, activeUsers: { $size: '$users' }, deliveryMinutes: 1 } },
    { $sort: { revenue: -1, orders: -1 } },
    { $limit: 20 },
  ];

  const result = await Order.aggregate(pipeline);
  return result.map((r) => ({
    region: r.city,
    city: r.city,
    revenue: r.revenue,
    orders: r.orders,
    activeUsers: r.activeUsers,
    averageDeliveryTime: r.deliveryMinutes != null ? Math.round(r.deliveryMinutes) : 0,
    customerSatisfaction: 0,
  }));
}

export async function getCustomerMetrics(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const [agg, signups] = await Promise.all([
    Order.aggregate<{ _id: null; customers: mongoose.Types.ObjectId[]; totalRevenue: number }>([
      { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
      { $group: { _id: null, customers: { $addToSet: '$userId' }, totalRevenue: { $sum: paidRevenue } } },
    ]),
    CustomerUser.countDocuments({ createdAt: { $gte: start, $lte: end } }),
  ]);
  const customers = agg[0]?.customers ?? [];
  const totalRevenue = agg[0]?.totalRevenue || 0;
  const totalCustomers = customers.length;

  // Returning = ordered in this period and also before it; everyone else is a first-time buyer.
  const [returning, previousBuyers] = await Promise.all([
    totalCustomers
      ? Order.distinct('userId', { ...scope, userId: { $in: customers }, createdAt: { $lt: start }, status: { $nin: ['cancelled'] } })
      : Promise.resolve([]),
    Order.distinct('userId', {
      ...scope,
      createdAt: { $gte: new Date(start.getTime() - (end.getTime() - start.getTime())), $lt: start },
      status: { $nin: ['cancelled'] },
    }),
  ]);
  const thisPeriod = new Set(customers.map(String));
  const retained = previousBuyers.filter((id) => thisPeriod.has(String(id))).length;

  return {
    totalCustomers,
    newCustomers: totalCustomers - returning.length,
    returningCustomers: returning.length,
    customerRetentionRate: previousBuyers.length > 0 ? round1((retained / previousBuyers.length) * 100) : 0,
    averageLifetimeValue: totalCustomers > 0 ? Math.round(totalRevenue / totalCustomers) : 0,
    customerAcquisitionCost: 0,
    churnRate: previousBuyers.length > 0 ? round1(((previousBuyers.length - retained) / previousBuyers.length) * 100) : 0,
    signups,
  };
}

export async function getOperationalMetrics(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const window = { ...scope, createdAt: { $gte: start, $lte: end } };
  const [total, delivered, cancelled, refunded, timing] = await Promise.all([
    Order.countDocuments(window),
    Order.countDocuments({ ...window, status: 'delivered' }),
    Order.countDocuments({ ...window, status: 'cancelled' }),
    Order.countDocuments({ ...window, refundStatus: { $in: ['pending', 'approved', 'processed'] } }),
    Order.aggregate<{ _id: null; minutes: number | null; onTime: number; rated: number }>([
      { $match: { ...window, status: 'delivered', deliveredAt: { $ne: null } } },
      {
        $group: {
          _id: null,
          minutes: { $avg: { $divide: [{ $subtract: ['$deliveredAt', '$createdAt'] }, 60000] } },
          onTime: { $sum: { $cond: [{ $and: [{ $ne: ['$slaDeadline', null] }, { $lte: ['$deliveredAt', '$slaDeadline'] }] }, 1, 0] } },
          rated: { $sum: { $cond: [{ $ne: ['$slaDeadline', null] }, 1, 0] } },
        },
      },
    ]),
  ]);
  const t = timing[0];

  return {
    averageDeliveryTime: t?.minutes != null ? Math.round(t.minutes) : 0,
    onTimeDeliveryRate: t && t.rated > 0 ? round1((t.onTime / t.rated) * 100) : 0,
    cancellationRate: total > 0 ? Math.round((cancelled / total) * 1000) / 10 : 0,
    refundRate: total > 0 ? round1((refunded / total) * 100) : 0,
    averageRating: 0,
    orderFulfillmentRate: total > 0 ? Math.round((delivered / total) * 1000) / 10 : 0,
    totalOrders: total,
    deliveredOrders: delivered,
    cancelledOrders: cancelled,
  };
}

export async function getRevenueBreakdown(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] }, paymentStatus: 'paid' } },
    { $unwind: '$items' },
    { $lookup: { from: 'customer_products', localField: 'items.productId', foreignField: '_id', as: 'prod' } },
    { $unwind: { path: '$prod', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: 'customer_categories', localField: 'prod.categoryId', foreignField: '_id', as: 'cat' } },
    { $unwind: { path: '$cat', preserveNullAndEmptyArrays: true } },
    { $group: { _id: { $ifNull: ['$cat.name', 'Uncategorized'] }, value: { $sum: { $multiply: ['$items.price', '$items.quantity'] } } } },
    { $sort: { value: -1 } },
  ];

  const result = await Order.aggregate(pipeline);
  const total = result.reduce((s, r) => s + r.value, 0);
  return result.map((r, i) => ({
    category: r._id || 'Uncategorized',
    value: r.value,
    percentage: total > 0 ? Math.round((r.value / total) * 1000) / 10 : 0,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));
}

const MONTH_NAMES = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export async function getGrowthTrends(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '90d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    { $group: { _id: { year: { $year: inTz('$createdAt') }, month: { $month: inTz('$createdAt') } }, revenue: { $sum: paidRevenue }, orders: { $sum: 1 } } },
    { $sort: { '_id.year': 1, '_id.month': 1 } },
  ];

  const result = await Order.aggregate(pipeline);
  return result.map((r, i) => {
    const prev = result[i - 1];
    const revGrowth = prev && prev.revenue > 0 ? Math.round(((r.revenue - prev.revenue) / prev.revenue) * 1000) / 10 : 0;
    const ordGrowth = prev && prev.orders > 0 ? Math.round(((r.orders - prev.orders) / prev.orders) * 1000) / 10 : 0;
    return { period: `${MONTH_NAMES[r._id.month]} ${r._id.year}`, revenue: r.revenue, orders: r.orders, revenueGrowth: revGrowth, ordersGrowth: ordGrowth };
  });
}

function hourLabels(): string[] {
  return Array.from({ length: 24 }, (_, i) => `${i % 12 || 12} ${i < 12 ? 'AM' : 'PM'}`);
}

async function peakHoursLogic(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '7d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    { $group: { _id: { $hour: inTz('$createdAt') }, orders: { $sum: 1 }, revenue: { $sum: paidRevenue } } },
    { $sort: { _id: 1 } },
  ];
  const result = await Order.aggregate(pipeline);
  const labels = hourLabels();
  const byHour = new Map<number, { hour: string; orders: number; revenue: number }>();
  for (const r of result) byHour.set(r._id, { hour: labels[r._id], orders: r.orders, revenue: r.revenue });
  return Array.from({ length: 24 }, (_, i) => byHour.get(i) || { hour: labels[i], orders: 0, revenue: 0 });
}

export async function getPeakHours(range?: Range, scope: StoreScope = {}) {
  return peakHoursLogic(range || '7d', scope);
}

export function getConversionFunnel() {
  return [];
}

export async function getPaymentMethods(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const pipeline: PipelineStage[] = [
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    {
      $group: {
        _id: { $toLower: { $ifNull: ['$paymentMethod.methodType', 'cash'] } },
        transactions: { $sum: 1 },
        revenue: { $sum: paidRevenue },
      },
    },
    { $sort: { revenue: -1, transactions: -1 } },
  ];

  const result = await Order.aggregate(pipeline);
  const totalRev = result.reduce((s, r) => s + r.revenue, 0);
  const methodLabels: Record<string, string> = {
    upi: 'UPI',
    card: 'Credit/Debit Card',
    cash: 'Cash on Delivery',
    cod: 'Cash on Delivery',
    wallet: 'Wallet',
    netbanking: 'Net Banking',
  };
  const label = (key: string) => methodLabels[key] || key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return result.map((r) => ({
    method: label(String(r._id)),
    transactions: r.transactions,
    revenue: r.revenue,
    percentage: totalRev > 0 ? Math.round((r.revenue / totalRev) * 1000) / 10 : 0,
  }));
}

export interface StoreOperationsRow {
  storeId: string;
  code: string;
  name: string;
  city: string;
  isActive: boolean;
  orders: number;
  picking: number;
  packing: number;
  /** On-time delivery % for orders with a deadline; null when none were delivered against one. */
  slaPct: number | null;
}

const ACTIVE_ORDER_STATUSES = ['pending', 'confirmed', 'getting-packed'];

interface StoreRef {
  id: string;
  code: string;
  name: string;
  city: string;
  isActive: boolean;
}

export async function getStoreOperations(range?: Range, limit = 8, scope: StoreScope = {}): Promise<StoreOperationsRow[]> {
  const { start, end } = getDateRange(range || '30d');
  const inRange = { $and: [{ $gte: ['$createdAt', start] }, { $lte: ['$createdAt', end] }] };
  const noStage = { $in: [{ $ifNull: ['$preparationStage', null] }, [null, '']] };
  const isActiveOrder = { $in: ['$status', ACTIVE_ORDER_STATUSES] };
  const deadline = { $ifNull: ['$slaDeadline', '$estimatedDelivery'] };
  const deliveredAgainstDeadline = {
    $and: [inRange, { $eq: ['$status', 'delivered'] }, { $ne: [{ $ifNull: [deadline, null] }, null] }, { $ne: [{ $ifNull: ['$deliveredAt', null] }, null] }],
  };

  const [grouped, darkStores, stores] = await Promise.all([
    Order.aggregate<{ _id: mongoose.Types.ObjectId | string | null; orders: number; picking: number; packing: number; slaTotal: number; slaOnTime: number }>([
      {
        $match: {
          ...scope,
          $or: [{ createdAt: { $gte: start, $lte: end }, status: { $ne: 'cancelled' } }, { status: { $in: ACTIVE_ORDER_STATUSES } }],
        },
      },
      {
        $group: {
          _id: { $ifNull: ['$storeId', '$offerHubKey'] },
          orders: { $sum: { $cond: [{ $and: [inRange, { $ne: ['$status', 'cancelled'] }] }, 1, 0] } },
          picking: {
            $sum: {
              $cond: [
                {
                  $and: [
                    isActiveOrder,
                    { $or: [{ $in: ['$preparationStage', ['awaiting_picker', 'picking']] }, { $and: [noStage, { $in: ['$status', ['pending', 'confirmed']] }] }] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          packing: {
            $sum: {
              $cond: [
                {
                  $and: [
                    isActiveOrder,
                    { $or: [{ $in: ['$preparationStage', ['packed', 'ready_for_pickup']] }, { $and: [noStage, { $eq: ['$status', 'getting-packed'] }] }] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          slaTotal: { $sum: { $cond: [deliveredAgainstDeadline, 1, 0] } },
          slaOnTime: { $sum: { $cond: [{ $and: [deliveredAgainstDeadline, { $lte: ['$deliveredAt', deadline] }] }, 1, 0] } },
        },
      },
    ]),
    DarkStore.find({}, { name: 1, code: 1, 'address.city': 1, isActive: 1 }).lean(),
    Store.find({ type: 'dark_store' }, { name: 1, code: 1, state: 1, status: 1 }).lean(),
  ]);

  // Orders reference either collection by _id, or only carry the store code in offerHubKey.
  const byId = new Map<string, StoreRef>();
  const byCode = new Map<string, StoreRef>();
  for (const s of stores) {
    const ref: StoreRef = { id: String(s._id), code: s.code ?? '', name: s.name, city: s.state ?? '', isActive: s.status === 'active' };
    byId.set(ref.id, ref);
    if (ref.code) byCode.set(ref.code, ref);
  }
  for (const d of darkStores) {
    const ref: StoreRef = { id: String(d._id), code: d.code, name: d.name, city: d.address?.city ?? '', isActive: d.isActive };
    byId.set(ref.id, ref);
    if (ref.code) byCode.set(ref.code, ref);
  }

  const rows = new Map<string, StoreOperationsRow & { slaTotal: number; slaOnTime: number }>();
  const rowFor = (ref: StoreRef) => {
    const key = ref.code || ref.id;
    let row = rows.get(key);
    if (!row) {
      row = { storeId: ref.id, code: ref.code, name: ref.name, city: ref.city, isActive: ref.isActive, orders: 0, picking: 0, packing: 0, slaPct: null, slaTotal: 0, slaOnTime: 0 };
      rows.set(key, row);
    }
    return row;
  };

  for (const g of grouped) {
    const rawKey = g._id == null ? '' : String(g._id);
    const ref = byId.get(rawKey) ?? byCode.get(rawKey) ?? { id: rawKey, code: rawKey, name: rawKey || 'Unassigned', city: '', isActive: true };
    const row = rowFor(ref);
    row.orders += g.orders;
    row.picking += g.picking;
    row.packing += g.packing;
    row.slaTotal += g.slaTotal;
    row.slaOnTime += g.slaOnTime;
  }

  const permitted = isScoped(scope)
    ? new Set(((scope.storeId as { $in?: unknown[] }).$in ?? [scope.storeId]).map(String))
    : null;
  for (const ref of byCode.values()) {
    if (ref.isActive && (!permitted || permitted.has(ref.id) || permitted.has(ref.code))) rowFor(ref);
  }

  return [...rows.values()]
    .map(({ slaTotal, slaOnTime, ...row }) => ({ ...row, slaPct: slaTotal > 0 ? round1((slaOnTime / slaTotal) * 100) : null }))
    .sort((a, b) => b.orders - a.orders || b.picking + b.packing - (a.picking + a.packing) || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export async function getOrdersByHour(range?: Range, scope: StoreScope = {}) {
  return peakHoursLogic(range || '7d', scope);
}

export interface EmployeeReportRow {
  id: string;
  name: string;
  code: string;
  store: string;
  role: 'picker' | 'rider';
  shifts: number;
  hours: number;
  orders: number;
  items: number;
  /** Pick accuracy, 0–100. Pickers only. */
  accuracy: number | null;
  /** Average pick or delivery minutes. */
  avgMinutes: number | null;
  /** On-time delivery rate, 0–100. Riders only. */
  onTimeRate: number | null;
  status: string;
  online: boolean;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function asPercent(n: number | null | undefined): number | null {
  if (n == null || Number.isNaN(n)) return null;
  const pct = n <= 1 ? n * 100 : n;
  return round1(pct);
}

function employeeStatus(user: { status?: string; isOnline?: boolean; onBreak?: boolean }, role: 'picker' | 'rider'): string {
  const status = String(user.status || 'PENDING').toUpperCase();
  if (user.isOnline) {
    if (user.onBreak) return 'On break';
    return role === 'picker' ? 'Picking' : 'On delivery';
  }
  if (status === 'ACTIVE') return 'Offline';
  return status.charAt(0) + status.slice(1).toLowerCase();
}

/** `currentLocationId` holds either a store code or a dark store / store document id; show the store name. */
async function workforceStoreLabels(locations: Array<unknown>): Promise<(location: unknown) => string> {
  const ids = [...new Set(locations.map((l) => String(l ?? '').trim()).filter((l) => mongoose.isValidObjectId(l) && /^[a-f0-9]{24}$/i.test(l)))];
  const labels = new Map<string, string>();
  if (ids.length) {
    const [darkStores, stores] = await Promise.all([
      DarkStore.find({ _id: { $in: ids } }).select('name code').lean(),
      Store.find({ _id: { $in: ids } }).select('name code').lean(),
    ]);
    for (const s of [...stores, ...darkStores] as Array<{ _id: unknown; name?: string; code?: string }>) {
      const label = s.name || s.code;
      if (label) labels.set(String(s._id), label);
    }
  }
  return (location) => {
    const key = String(location ?? '').trim();
    return key ? labels.get(key) ?? key : '—';
  };
}

async function attendanceByUser(userIds: mongoose.Types.ObjectId[], start: Date, end: Date) {
  const rows = await PickerAttendance.aggregate<{ _id: mongoose.Types.ObjectId; shifts: number; minutes: number; orders: number }>([
    { $match: { userId: { $in: userIds }, punchIn: { $gte: start, $lte: end } } },
    {
      $group: {
        _id: '$userId',
        shifts: { $sum: 1 },
        minutes: {
          $sum: {
            $cond: [
              { $gt: ['$totalWorkedMinutes', 0] },
              '$totalWorkedMinutes',
              {
                $cond: [
                  { $ifNull: ['$punchOut', false] },
                  0,
                  { $max: [0, { $divide: [{ $subtract: ['$$NOW', '$punchIn'] }, 60000] }] },
                ],
              },
            ],
          },
        },
        orders: { $sum: { $ifNull: ['$ordersCompleted', 0] } },
      },
    },
  ]);
  return new Map(rows.map((row) => [String(row._id), row]));
}

/** Picker output for the Employee Report: attendance plus darkstore pick assignments. */
export async function getPickerAnalytics(range?: Range): Promise<EmployeeReportRow[]> {
  const { start, end } = getDateRange(range || '30d');
  const pickers = await PickerUser.find({
    workforceRole: 'picker',
    status: { $nin: ['REJECTED', 'DELETION_PENDING'] },
  })
    .select('name uniqueId currentLocationId status isOnline onBreak hhdUserId')
    .sort({ isOnline: -1, name: 1 })
    .limit(500)
    .lean();

  if (pickers.length === 0) return [];

  const ids = pickers.map((picker) => picker._id as mongoose.Types.ObjectId);
  const idStrings = ids.map((id) => String(id));
  const hhdIds = pickers
    .map((picker) => (picker as { hhdUserId?: unknown }).hhdUserId)
    .filter((id) => id && mongoose.isValidObjectId(String(id)))
    .map((id) => new mongoose.Types.ObjectId(String(id)));
  const [attendance, picks, handheld, storeOf] = await Promise.all([
    attendanceByUser(ids, start, end),
    Order.aggregate<{ _id: string; orders: number; items: number; accuracy: number | null; avgMinutes: number | null }>([
      {
        $match: {
          'pickerAssignment.pickerId': { $in: idStrings },
          'pickerAssignment.assignedAt': { $gte: start, $lte: end },
        },
      },
      {
        $group: {
          _id: '$pickerAssignment.pickerId',
          orders: { $sum: 1 },
          items: { $sum: { $ifNull: ['$item_count', { $size: { $ifNull: ['$items', []] } }] } },
          accuracy: { $avg: '$pickingData.accuracy' },
          avgMinutes: {
            $avg: {
              $cond: [
                { $and: [{ $ifNull: ['$pickingData.startTime', false] }, { $ifNull: ['$pickingData.endTime', false] }] },
                { $divide: [{ $subtract: ['$pickingData.endTime', '$pickingData.startTime'] }, 60000] },
                null,
              ],
            },
          },
        },
      },
    ]),
    // Picking happens on the handheld; its completed-order log is the record of what each picker packed.
    hhdIds.length === 0
      ? Promise.resolve([])
      : HHDCompletedOrder.aggregate<{ _id: mongoose.Types.ObjectId; orders: number; items: number; avgSeconds: number | null }>([
          { $match: { userId: { $in: hhdIds }, status: { $in: COMPLETED_ORDER_STATUSES }, completedAt: { $gte: start, $lte: end } } },
          {
            $group: {
              _id: '$userId',
              orders: { $sum: 1 },
              items: { $sum: { $ifNull: ['$unitCount', { $ifNull: ['$itemCount', 0] }] } },
              avgSeconds: {
                $avg: {
                  $cond: [
                    { $gt: [{ $ifNull: ['$pickTimeSeconds', 0] }, 0] },
                    '$pickTimeSeconds',
                    {
                      $cond: [
                        { $and: [{ $ifNull: ['$startedAt', false] }, { $ifNull: ['$completedAt', false] }] },
                        { $divide: [{ $subtract: ['$completedAt', '$startedAt'] }, 1000] },
                        null,
                      ],
                    },
                  ],
                },
              },
            },
          },
        ]),
    workforceStoreLabels(pickers.map((picker) => picker.currentLocationId)),
  ]);
  const picksById = new Map(picks.map((row) => [String(row._id), row]));
  const handheldById = new Map(handheld.map((row) => [String(row._id), row]));

  return pickers
    .map((picker) => {
      const id = String(picker._id);
      const shift = attendance.get(id);
      const pick = picksById.get(id);
      const hhdId = (picker as { hhdUserId?: unknown }).hhdUserId;
      const hand = hhdId ? handheldById.get(String(hhdId)) : undefined;
      const orders = Math.max(pick?.orders || 0, hand?.orders || 0, shift?.orders || 0);
      const minutes = shift?.minutes || 0;
      const handMinutes = hand?.avgSeconds != null ? hand.avgSeconds / 60 : null;
      return {
        id,
        name: (picker.name || '').trim() || 'Picker',
        code: picker.uniqueId || '',
        store: storeOf(picker.currentLocationId),
        role: 'picker' as const,
        shifts: shift?.shifts || 0,
        hours: round1(minutes / 60),
        orders,
        items: Math.max(pick?.items || 0, hand?.items || 0),
        accuracy: asPercent(pick?.accuracy),
        avgMinutes:
          pick?.avgMinutes != null ? Math.round(pick.avgMinutes)
          : handMinutes != null ? Math.round(handMinutes)
          : orders > 0 && minutes > 0 ? Math.round(minutes / orders) : null,
        onTimeRate: null,
        status: employeeStatus(picker as { status?: string; isOnline?: boolean; onBreak?: boolean }, 'picker'),
        online: Boolean(picker.isOnline),
      };
    })
    .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));
}

/** One picker's report row, scoped to an optional date window. */
export async function getPickerDrilldown(pickerId: string, startDate?: string, endDate?: string): Promise<EmployeeReportRow> {
  if (!mongoose.isValidObjectId(pickerId)) throw AppError.validation('Invalid picker id');
  const start = startDate ? new Date(startDate) : getDateRange('30d').start;
  const end = endDate ? new Date(endDate) : new Date();
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw AppError.validation('Invalid date window');

  const rows = await getPickerAnalytics('90d');
  const match = rows.find((row) => row.id === pickerId);
  if (!match) throw AppError.notFound('Picker');

  const [shift] = await PickerAttendance.aggregate<{ shifts: number; minutes: number; orders: number }>([
    { $match: { userId: new mongoose.Types.ObjectId(pickerId), punchIn: { $gte: start, $lte: end } } },
    {
      $group: {
        _id: null,
        shifts: { $sum: 1 },
        minutes: { $sum: { $ifNull: ['$totalWorkedMinutes', 0] } },
        orders: { $sum: { $ifNull: ['$ordersCompleted', 0] } },
      },
    },
  ]);
  return {
    ...match,
    shifts: shift?.shifts || 0,
    hours: round1((shift?.minutes || 0) / 60),
    orders: Math.max(match.orders, shift?.orders || 0),
  };
}

/** Rider output for the Employee Report: attendance plus delivered orders. */
export async function getRiderPerformance(range?: Range): Promise<EmployeeReportRow[]> {
  const { start, end } = getDateRange(range || '30d');
  const riders = await PickerUser.find({
    workforceRole: 'rider',
    status: { $nin: ['REJECTED', 'DELETION_PENDING'] },
  })
    .select('name uniqueId currentLocationId status isOnline onBreak')
    .sort({ isOnline: -1, name: 1 })
    .limit(500)
    .lean();

  if (riders.length === 0) return [];

  const ids = riders.map((rider) => rider._id as mongoose.Types.ObjectId);
  const [attendance, deliveries, storeOf] = await Promise.all([
    attendanceByUser(ids, start, end),
    Order.aggregate<{ _id: mongoose.Types.ObjectId; orders: number; items: number; onTime: number; rated: number; minutes: number; timed: number }>([
      { $match: { pickerId: { $in: ids }, status: 'delivered', deliveredAt: { $gte: start, $lte: end } } },
      {
        $group: {
          _id: '$pickerId',
          orders: { $sum: 1 },
          items: { $sum: { $size: { $ifNull: ['$items', []] } } },
          onTime: {
            $sum: {
              $cond: [{ $and: [{ $ne: ['$slaDeadline', null] }, { $lte: ['$deliveredAt', '$slaDeadline'] }] }, 1, 0],
            },
          },
          rated: { $sum: { $cond: [{ $ne: ['$slaDeadline', null] }, 1, 0] } },
          minutes: {
            $sum: {
              $cond: [
                { $and: [{ $ne: ['$acceptedAt', null] }, { $ne: ['$deliveredAt', null] }] },
                { $divide: [{ $subtract: ['$deliveredAt', '$acceptedAt'] }, 60000] },
                0,
              ],
            },
          },
          timed: { $sum: { $cond: [{ $and: [{ $ne: ['$acceptedAt', null] }, { $ne: ['$deliveredAt', null] }] }, 1, 0] } },
        },
      },
    ]),
    workforceStoreLabels(riders.map((rider) => rider.currentLocationId)),
  ]);
  const deliveriesById = new Map(deliveries.map((row) => [String(row._id), row]));

  return riders
    .map((rider) => {
      const id = String(rider._id);
      const shift = attendance.get(id);
      const trip = deliveriesById.get(id);
      const orders = Math.max(trip?.orders || 0, shift?.orders || 0);
      return {
        id,
        name: (rider.name || '').trim() || 'Rider',
        code: rider.uniqueId || '',
        store: storeOf(rider.currentLocationId),
        role: 'rider' as const,
        shifts: shift?.shifts || 0,
        hours: round1((shift?.minutes || 0) / 60),
        orders,
        items: trip?.items || 0,
        accuracy: null,
        avgMinutes: trip && trip.timed > 0 ? Math.round(trip.minutes / trip.timed) : null,
        onTimeRate: trip && trip.rated > 0 ? round1((trip.onTime / trip.rated) * 100) : null,
        status: employeeStatus(rider as { status?: string; isOnline?: boolean; onBreak?: boolean }, 'rider'),
        online: Boolean(rider.isOnline),
      };
    })
    .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));
}

export async function getInventoryHealth() {
  const products = await Product.find({ isActive: true }).select('name sku stockQuantity lowStockThreshold categoryId').limit(100).lean();
  return products.map((p) => ({
    sku: p.sku || p._id.toString(),
    name: p.name,
    stockLevel: p.stockQuantity || 0,
    lowStockThreshold: p.lowStockThreshold || 10,
    status: (p.stockQuantity || 0) <= (p.lowStockThreshold || 10) ? 'low' : 'ok',
  }));
}

export async function getTransferSummary(range?: Range) {
  const { start, end } = getDateRange(range || '30d');
  const rows = await WDTransferRequest.aggregate<{
    _id: string;
    transfers: number;
    completed: number;
    requestedUnits: number;
    receivedUnits: number;
    dispatchedUnits: number;
    leadMs: number;
  }>([
    { $match: { createdAt: { $gte: start, $lte: end } } },
    {
      $project: {
        dark_store_id: 1,
        status: 1,
        requested: { $sum: '$items.requested_qty' },
        packed: { $sum: '$items.packed_qty' },
        received: { $sum: '$items.received_qty' },
        leadMs: {
          $cond: [{ $eq: ['$status', 'completed'] }, { $subtract: ['$updatedAt', '$createdAt'] }, null],
        },
      },
    },
    {
      $group: {
        _id: '$dark_store_id',
        transfers: { $sum: 1 },
        completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        requestedUnits: { $sum: '$requested' },
        dispatchedUnits: { $sum: { $cond: [{ $in: ['$status', ['dispatched', 'completed']] }, '$packed', 0] } },
        receivedUnits: { $sum: '$received' },
        leadMs: { $avg: '$leadMs' },
      },
    },
    { $sort: { transfers: -1 } },
  ]);

  return rows.map((r) => ({
    darkStore: r._id,
    transfers: r.transfers,
    completed: r.completed,
    requestedUnits: r.requestedUnits,
    receivedUnits: r.receivedUnits,
    discrepancyRate:
      r.dispatchedUnits > 0
        ? Math.round((Math.abs(r.dispatchedUnits - r.receivedUnits) / r.dispatchedUnits) * 1000) / 10
        : 0,
    avgLeadHours: r.leadMs ? Math.round((r.leadMs / 3_600_000) * 10) / 10 : null,
  }));
}

export async function getFinancialSummary(range?: Range, scope: StoreScope = {}) {
  const { start, end } = getDateRange(range || '30d');
  const agg = await Order.aggregate([
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    {
      $group: {
        _id: null,
        totalRevenue: { $sum: paidRevenue },
        totalOrders: { $sum: 1 },
        paidOrders: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, 1, 0] } },
        totalDiscount: { $sum: '$discount' },
        totalDeliveryFee: { $sum: '$deliveryFee' },
      },
    },
  ]);

  const r = agg[0] || {};
  // Same basis as the realtime KPI: collected revenue over the orders that were actually paid.
  const aov = r.paidOrders > 0 ? Math.round(r.totalRevenue / r.paidOrders) : 0;
  return {
    totalRevenue: r.totalRevenue || 0,
    totalOrders: r.totalOrders || 0,
    totalDiscount: r.totalDiscount || 0,
    totalDeliveryFee: r.totalDeliveryFee || 0,
    averageOrderValue: aov,
  };
}

export interface CustomReportPayload {
  dimensions?: string[];
  metrics?: string[];
  dateFrom?: string;
  dateTo?: string;
}

export async function createCustomReport(payload: CustomReportPayload) {
  const { dimensions = [], metrics = [], dateFrom, dateTo } = payload;
  const start = dateFrom ? new Date(dateFrom) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const end = dateTo ? new Date(dateTo) : new Date();

  const matchStage = { createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } };

  const groupId: Record<string, unknown> = {};
  if (dimensions.includes('hour')) groupId.hour = { $hour: inTz('$createdAt') };
  if (dimensions.includes('day')) groupId.day = { $dayOfMonth: inTz('$createdAt') };
  if (dimensions.includes('month')) groupId.month = { $month: inTz('$createdAt') };
  if (dimensions.includes('year')) groupId.year = { $year: inTz('$createdAt') };
  if (dimensions.includes('city')) groupId.city = { $ifNull: ['$deliveryAddress.city', 'Unknown'] };
  const groupIdValue = Object.keys(groupId).length === 0 ? null : groupId;

  const groupStage: { _id: unknown; revenue?: unknown; orders?: unknown } = { _id: groupIdValue };
  if (metrics.includes('revenue')) groupStage.revenue = { $sum: paidRevenue };
  if (metrics.includes('orders')) groupStage.orders = { $sum: 1 };

  const pipeline: PipelineStage[] = [{ $match: matchStage }, { $group: groupStage as PipelineStage.Group['$group'] }];
  return Order.aggregate(pipeline);
}

export interface ExportReportParams {
  format?: 'csv' | 'json';
  range?: Range;
  report?: 'orders-by-hour' | 'financial-summary' | 'overview' | 'sales' | 'operations' | 'customers' | 'people';
}

export async function exportReportData(params: ExportReportParams, scope: StoreScope = {}) {
  const { range, report = 'overview' } = params;
  const { start, end } = getDateRange(range || '30d');

  if (report === 'orders-by-hour') return peakHoursLogic(range || '7d', scope);

  if (report === 'sales') return getProductPerformance(range, scope);

  if (report === 'operations') return getRegionalPerformance(range, scope);

  if (report === 'customers') return [await getCustomerMetrics(range, scope)];

  if (report === 'people') {
    const [pickers, riders] = await Promise.all([getPickerAnalytics(range), getRiderPerformance(range)]);
    return [...pickers, ...riders];
  }

  if (report === 'financial-summary') {
    const agg = await Order.aggregate([
      { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
      { $group: { _id: null, totalRevenue: { $sum: paidRevenue }, totalOrders: { $sum: 1 } } },
    ]);
    return agg[0] || { totalRevenue: 0, totalOrders: 0 };
  }

  return Order.aggregate([
    { $match: { ...scope, createdAt: { $gte: start, $lte: end }, status: { $nin: ['cancelled'] } } },
    { $group: { _id: { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: BUSINESS_TZ } }, revenue: { $sum: paidRevenue }, orders: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
}

export function toCsv(data: unknown): string {
  const rows: Record<string, unknown>[] = Array.isArray(data) ? data : [data as Record<string, unknown>];
  const headers = rows.length ? Object.keys(rows[0]) : [];
  return [headers.join(',')].concat(rows.map((r) => headers.map((h) => JSON.stringify(r[h] ?? '')).join(','))).join('\n');
}

export interface LiveAlert {
  id: string;
  title: string;
  detail: string;
  severity: 'critical' | 'warning' | 'info';
  at: string;
  linkTo: string;
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Operational problems the command centre should act on. Derived from open orders,
 * store stock, and any alerts already recorded — empty when nothing needs action.
 */
export async function getLiveAlerts(scope: StoreScope = {}): Promise<LiveAlert[]> {
  const now = new Date();
  const staleAt = new Date(now.getTime() - 15 * 60 * 1000);
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const open = { $nin: ['delivered', 'cancelled'] as const };

  const [sla, unassigned, paymentFailed, stuckPacking, refunds, deliveryFailed, outOfStock, lowStock, stored] = await Promise.all([
    Order.countDocuments({
      ...scope,
      status: open,
      $or: [{ slaDeadline: { $lt: now } }, { estimatedDelivery: { $lt: now } }],
    }),
    Order.countDocuments({
      ...scope,
      status: open,
      riderId: null,
      pickerId: null,
      createdAt: { $lte: staleAt },
    }),
    Order.countDocuments({ ...scope, paymentStatus: 'failed', status: open, createdAt: { $gte: dayAgo } }),
    Order.countDocuments({ ...scope, status: 'getting-packed', updatedAt: { $lte: staleAt } }),
    Order.countDocuments({ ...scope, refundStatus: 'pending' }),
    Order.countDocuments({ ...scope, deliveryFailedAt: { $exists: true, $ne: null }, status: open }),
    StoreInventory.countDocuments({ ...scope, quantity: { $lte: 0 } }),
    StoreInventory.countDocuments({
      ...scope,
      $expr: { $and: [{ $gt: ['$quantity', 0] }, { $lte: ['$quantity', '$lowStockThreshold'] }] },
    }),
    // Recorded alerts carry no location, so they are network-wide and only shown to global callers.
    isScoped(scope)
      ? []
      : Alert.find({ status: { $in: ['open', 'acknowledged'] } })
          .sort({ createdAt: -1 })
          .limit(5)
          .select('id title description priority createdAt')
          .lean(),
  ]);

  const at = now.toISOString();
  const alerts: LiveAlert[] = [];

  if (sla > 0) {
    alerts.push({
      id: 'sla-breach',
      title: `SLA breach — ${countLabel(sla, 'order', 'orders')}`,
      detail: 'Open orders are past their delivery deadline',
      severity: 'critical',
      at,
      linkTo: '/orders',
    });
  }
  if (deliveryFailed > 0) {
    alerts.push({
      id: 'delivery-failed',
      title: `Delivery failed — ${countLabel(deliveryFailed, 'order', 'orders')}`,
      detail: 'Riders marked these deliveries failed and they are still open',
      severity: 'critical',
      at,
      linkTo: '/orders',
    });
  }
  if (paymentFailed > 0) {
    alerts.push({
      id: 'payment-failed',
      title: `Payment failed — ${countLabel(paymentFailed, 'order', 'orders')}`,
      detail: 'Failed payments in the last 24 hours that were not cancelled',
      severity: 'critical',
      at,
      linkTo: '/payments',
    });
  }
  if (unassigned > 0) {
    alerts.push({
      id: 'unassigned',
      title: `No rider — ${countLabel(unassigned, 'order', 'orders')}`,
      detail: 'Open for more than 15 minutes with nobody assigned',
      severity: 'warning',
      at,
      linkTo: '/orders',
    });
  }
  if (stuckPacking > 0) {
    alerts.push({
      id: 'stuck-packing',
      title: `Packing stalled — ${countLabel(stuckPacking, 'order', 'orders')}`,
      detail: 'Still in packing after 15 minutes',
      severity: 'warning',
      at,
      linkTo: '/orders',
    });
  }
  if (refunds > 0) {
    alerts.push({
      id: 'refunds-pending',
      title: `Refunds pending — ${refunds}`,
      detail: 'Refund requests waiting for a decision',
      severity: 'warning',
      at,
      linkTo: '/returns',
    });
  }
  if (outOfStock > 0) {
    alerts.push({
      id: 'out-of-stock',
      title: `Out of stock — ${countLabel(outOfStock, 'SKU', 'SKUs')}`,
      detail: 'Store shelves with nothing left to pick',
      severity: 'critical',
      at,
      linkTo: '/store-inv',
    });
  } else if (lowStock > 0) {
    alerts.push({
      id: 'low-stock',
      title: `Low stock — ${countLabel(lowStock, 'SKU', 'SKUs')}`,
      detail: 'Store shelves at or under their reorder level',
      severity: 'info',
      at,
      linkTo: '/store-inv',
    });
  }

  const freshSince = new Date(now.getTime() - 6 * 60 * 60 * 1000);
  const freshOrders = await Order.find({
    ...scope,
    status: { $in: ['pending', 'confirmed', 'getting-packed'] },
    createdAt: { $gte: freshSince },
  })
    .sort({ createdAt: -1 })
    .limit(3)
    .select('orderNumber customerName totalBill createdAt')
    .lean();
  for (const order of freshOrders) {
    const number = String(order.orderNumber || '').trim();
    alerts.push({
      id: `new-order-${String(order._id)}`,
      title: number ? `New order ${number}` : 'New customer order',
      detail: [order.customerName, typeof order.totalBill === 'number' ? `?${order.totalBill}` : ''].filter(Boolean).join(' · ') || 'Waiting to be packed',
      severity: 'info',
      at: order.createdAt ? new Date(order.createdAt).toISOString() : at,
      linkTo: `/orders/${String(order._id)}`,
    });
  }

  for (const row of stored) {
    const priority = String(row.priority || 'medium');
    alerts.push({
      id: String(row.id),
      title: row.title,
      detail: row.description,
      severity: priority === 'critical' || priority === 'high' ? 'critical' : priority === 'low' ? 'info' : 'warning',
      at: row.createdAt ? new Date(row.createdAt).toISOString() : at,
      linkTo: '/exceptions',
    });
  }

  const rank = { critical: 0, warning: 1, info: 2 };
  const ranked = alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const freshIds = new Set(freshOrders.map((order) => `new-order-${String(order._id)}`));
  const fresh = ranked.filter((alert) => freshIds.has(alert.id));
  const rest = ranked.filter((alert) => !freshIds.has(alert.id));
  return [...fresh, ...rest].slice(0, 8);
}

export type ExceptionCategory = 'Order stuck' | 'Payment' | 'Picking / packing' | 'Delivery' | 'Resolved';
export type ExceptionTone = 'red' | 'amber' | 'blue' | 'green' | 'grey';

export interface LiveExceptionCase {
  id: string;
  order: string;
  store: string;
  type: string;
  raisedAt: string;
  owner: string;
  age: string;
  status: { label: string; tone: ExceptionTone };
  category: ExceptionCategory;
  ownerId: string | null;
  escalated: boolean;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolution: string | null;
  resolutionNote: string | null;
  escalatedTo: string | null;
  escalatedAt: string | null;
  escalationReason: string | null;
  history: Array<{ at: string | null; status: string; note: string | null; actor: string | null }>;
}

type ExceptionOverlay = {
  status?: string;
  acknowledgedBy?: string;
  acknowledgedAt?: Date;
  ownerId?: string;
  ownerName?: string;
  resolvedBy?: string;
  resolvedAt?: Date;
  resolutionCode?: string;
  resolutionNote?: string;
  escalatedTo?: string;
  escalatedAt?: Date;
  escalationReason?: string;
  timeline?: Array<{ at?: Date; status?: string; note?: string | null; actor?: string | null }>;
};

const isoOrNull = (d?: Date | null) => (d ? new Date(d).toISOString() : null);

type ExceptionBase = Omit<LiveExceptionCase, 'ownerId' | 'escalated' | 'acknowledgedBy' | 'acknowledgedAt' | 'resolvedBy' | 'resolvedAt' | 'resolution' | 'resolutionNote' | 'escalatedTo' | 'escalatedAt' | 'escalationReason' | 'history'>;

/** Folds the admin's actions (stored on the Alert keyed by the exception id) onto a detected case. */
function withOverlay(base: ExceptionBase, o?: ExceptionOverlay | null): LiveExceptionCase {
  const done = o?.status === 'resolved' || o?.status === 'dismissed';
  const escalated = !done && Boolean(o?.escalatedAt);
  const target = o?.escalatedTo ? ESCALATION_TARGETS[o.escalatedTo as keyof typeof ESCALATION_TARGETS] ?? o.escalatedTo : null;
  const status = done
    ? { label: 'Resolved', tone: 'green' as const }
    : escalated
      ? { label: `Escalated · ${target ?? 'Ops'}`, tone: 'red' as const }
      : o?.acknowledgedAt
        ? { label: 'Acknowledged', tone: 'amber' as const }
        : base.status;
  return {
    ...base,
    owner: o?.ownerName || o?.acknowledgedBy || (done ? o?.resolvedBy : undefined) || base.owner,
    status,
    category: done ? 'Resolved' : base.category,
    ownerId: o?.ownerId ?? null,
    escalated,
    acknowledgedBy: o?.acknowledgedAt ? o.acknowledgedBy ?? null : null,
    acknowledgedAt: isoOrNull(o?.acknowledgedAt),
    resolvedBy: done ? o?.resolvedBy ?? null : null,
    resolvedAt: done ? isoOrNull(o?.resolvedAt) : null,
    resolution: done && o?.resolutionCode ? RESOLUTION_CODES[o.resolutionCode as keyof typeof RESOLUTION_CODES] ?? o.resolutionCode : null,
    resolutionNote: done ? o?.resolutionNote ?? null : null,
    escalatedTo: target,
    escalatedAt: isoOrNull(o?.escalatedAt),
    escalationReason: o?.escalationReason ?? null,
    history: (o?.timeline ?? [])
      .slice(-12)
      .reverse()
      .map((t) => ({ at: isoOrNull(t.at), status: String(t.status ?? ''), note: t.note ?? null, actor: t.actor ?? null })),
  };
}

function clock(value?: Date | string | null): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
}

function ageLabel(value?: Date | string | null): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  const ms = Date.now() - date.getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'now';
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  if (hours < 24) return rem ? `${hours} h ${rem} m` : `${hours} h`;
  return `${Math.round(hours / 24)} d`;
}

function storeLabel(order: { offerHubKey?: string | null; adminFulfillment?: { displayName?: string } }): string {
  return order.offerHubKey || order.adminFulfillment?.displayName || 'Network';
}

function ownerLabel(order: { adminFulfillment?: { pickerName?: string; riderName?: string } }, assigned?: string): string {
  if (assigned) return assigned;
  return order.adminFulfillment?.pickerName || order.adminFulfillment?.riderName || 'Unassigned';
}

type ExceptionKind = 'delivery' | 'payment' | 'packing' | 'unassigned' | 'sla';

const KIND_META: Record<ExceptionKind, { type: string; label: string; tone: ExceptionTone; category: ExceptionCategory }> = {
  delivery: { type: 'Delivery failed', label: 'Delivery failed', tone: 'red', category: 'Delivery' },
  payment: { type: 'Payment failure', label: 'Payment failed', tone: 'red', category: 'Payment' },
  packing: { type: 'Packing stalled', label: 'In progress', tone: 'amber', category: 'Picking / packing' },
  unassigned: { type: 'No rider or picker', label: 'Waiting', tone: 'blue', category: 'Order stuck' },
  sla: { type: 'SLA breach', label: 'SLA breached', tone: 'red', category: 'Order stuck' },
};

interface ExceptionOrder {
  _id: mongoose.Types.ObjectId;
  orderNumber?: string;
  offerHubKey?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  adminFulfillment?: { displayName?: string; pickerName?: string; riderName?: string };
}

/**
 * Open operational exceptions for the Exception Centre. Built from live orders plus
 * any alert already assigned an owner, so the board moves as fulfillment changes.
 */
export async function getLiveExceptions(scope: StoreScope = {}): Promise<LiveExceptionCase[]> {
  const now = new Date();
  const staleAt = new Date(now.getTime() - 15 * 60 * 1000);
  const open = { $nin: ['delivered', 'cancelled'] as const };
  const select = 'orderNumber offerHubKey createdAt updatedAt adminFulfillment';
  const scoped = isScoped(scope);

  const [delivery, payment, packing, unassigned, sla, stored, resolved] = await Promise.all([
    Order.find({ ...scope, status: open, deliveryFailedAt: { $exists: true, $ne: null } }).sort({ deliveryFailedAt: -1 }).limit(20).select(select).lean(),
    Order.find({ ...scope, status: open, paymentStatus: 'failed' }).sort({ updatedAt: -1 }).limit(20).select(select).lean(),
    Order.find({ ...scope, status: 'getting-packed', updatedAt: { $lte: staleAt } }).sort({ updatedAt: -1 }).limit(20).select(select).lean(),
    Order.find({ ...scope, status: open, riderId: null, pickerId: null, createdAt: { $lte: staleAt } }).sort({ createdAt: -1 }).limit(20).select(select).lean(),
    Order.find({
      ...scope,
      status: open,
      $or: [{ slaDeadline: { $lt: now } }, { estimatedDelivery: { $lt: now } }],
    }).sort({ updatedAt: -1 }).limit(20).select(select).lean(),
    scoped ? [] : Alert.find({ status: { $in: ['open', 'acknowledged'] } }).sort({ createdAt: -1 }).limit(40).lean(),
    scoped ? [] : Alert.find({ status: { $in: ['resolved', 'dismissed'] } }).sort({ updatedAt: -1 }).limit(20).lean(),
  ]);

  const buckets: Array<{ kind: ExceptionKind; orders: ExceptionOrder[] }> = [
    { kind: 'delivery', orders: delivery as ExceptionOrder[] },
    { kind: 'payment', orders: payment as ExceptionOrder[] },
    { kind: 'packing', orders: packing as ExceptionOrder[] },
    { kind: 'unassigned', orders: unassigned as ExceptionOrder[] },
    { kind: 'sla', orders: sla as ExceptionOrder[] },
  ];

  const draftIds: string[] = [];
  const drafts: Array<{ id: string; order: ExceptionOrder; kind: ExceptionKind; at: Date }> = [];
  const seen = new Set<string>();
  for (const bucket of buckets) {
    for (const order of bucket.orders) {
      const key = String(order._id);
      if (seen.has(key)) continue;
      seen.add(key);
      const id = `ord:${key}:${bucket.kind}`;
      draftIds.push(id);
      drafts.push({ id, order, kind: bucket.kind, at: order.updatedAt || order.createdAt || now });
    }
  }

  const ownerRows = draftIds.length
    ? ((await Alert.find({ id: { $in: draftIds } }).lean()) as Array<ExceptionOverlay & { id: string }>)
    : [];
  const overlays = new Map(ownerRows.map((row) => [row.id, row]));

  const cases: LiveExceptionCase[] = [];
  for (const draft of drafts) {
    const meta = KIND_META[draft.kind];
    cases.push(withOverlay({
      id: draft.id,
      order: draft.order.orderNumber || draft.id,
      store: storeLabel(draft.order),
      type: meta.type,
      raisedAt: clock(draft.at),
      owner: ownerLabel(draft.order),
      age: ageLabel(draft.at),
      status: { label: meta.label, tone: meta.tone },
      category: meta.category,
    }, overlays.get(draft.id)));
  }

  for (const row of stored) {
    if (cases.some((item) => item.id === row.id)) continue;
    const priority = row.priority === 'critical' || row.priority === 'high' ? 'red' : row.priority === 'low' ? 'blue' : 'amber';
    const category: ExceptionCategory =
      row.type === 'delayed_delivery' || row.type === 'rider_no_show' || row.type === 'rto_return' ? 'Delivery' : 'Order stuck';
    cases.push(withOverlay({
      id: row.id,
      order: row.source?.orderId || row.id,
      store: row.source?.zone || 'Network',
      type: row.title,
      raisedAt: clock(row.createdAt),
      owner: 'Unassigned',
      age: ageLabel(row.createdAt),
      status: { label: row.status === 'acknowledged' ? 'In progress' : 'Open', tone: priority },
      category,
    }, row));
  }

  for (const row of resolved) {
    if (cases.some((item) => item.id === row.id)) continue;
    cases.push(withOverlay({
      id: row.id,
      order: row.source?.orderId || row.id,
      store: row.source?.zone || 'Network',
      type: row.title,
      raisedAt: clock(row.createdAt),
      owner: 'Unassigned',
      age: ageLabel(row.resolvedAt || row.updatedAt || row.createdAt),
      status: { label: 'Resolved', tone: 'green' },
      category: 'Resolved',
    }, row));
  }

  return cases;
}

export interface ScannerDeviceDto {
  id: string;
  store: string;
  operator: string;
  lastActivity: string;
  network: string;
  lastSync: string;
  scansToday: string;
  status: { label: string; tone: ExceptionTone };
}

export interface ScannerFeedDto {
  id: string;
  time: string;
  store: string;
  operator: string;
  action: string;
  reference: string;
  device: string;
  status: { label: string; tone: ExceptionTone };
  tab: 'Scan activity' | 'Exceptions' | 'Audit';
  /** ISO timestamp, so the dashboard can count today's events. */
  at: string | null;
}

/** Handhelds that never reported an id send placeholders instead of leaving it blank. */
const NO_DEVICE = ['', 'N/A', 'n/a', 'NA', 'na', '-', '—', 'null', 'undefined'];
const deviceLabel = (id?: string | null) => (id && !NO_DEVICE.includes(id.trim()) ? id.trim() : '—');

/** Time for today's events, date and time for older ones. */
function stamp(value?: Date | string | null): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const day = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
  if (day(date) === day(new Date())) return clock(date);
  return date.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
}

const isoOf = (value?: Date | string | null): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Scanner rows store handheld (HHD) or workforce user ids; show the person's name instead. */
async function scannerOperatorNames(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const valid = [...new Set(ids.map((id) => String(id ?? '').trim()).filter((id) => mongoose.isValidObjectId(id)))];
  const names = new Map<string, string>();
  if (!valid.length) return names;
  const [hhd, workforce] = await Promise.all([
    HHDUser.find({ _id: { $in: valid } }).select('name').lean(),
    PickerUser.find({ _id: { $in: valid } }).select('name').lean(),
  ]);
  for (const user of [...workforce, ...hhd] as Array<{ _id: unknown; name?: string }>) {
    if (user.name) names.set(String(user._id), user.name);
  }
  return names;
}

function scannerTone(status: string): ExceptionTone {
  const value = status.toLowerCase();
  if (value.includes('online') || value.includes('ok') || value.includes('verified') || value.includes('active')) return 'green';
  if (value.includes('idle') || value.includes('warn') || value.includes('pending')) return 'amber';
  if (value.includes('offline') || value.includes('fail') || value.includes('error')) return 'red';
  return 'grey';
}

function deviceHealth(last: Date | null, explicit?: string): string {
  const raw = (explicit || '').toLowerCase();
  if (raw.includes('offline') || raw.includes('maintenance')) return 'Offline';
  if (!last) return raw.includes('assigned') || raw.includes('available') || raw.includes('online') ? 'Online' : 'Idle';
  const age = Date.now() - last.getTime();
  if (age < 5 * 60 * 1000) return 'Online';
  if (age < 30 * 60 * 1000) return 'Idle';
  return 'Offline';
}

/** Handheld fleet plus the latest scans, handovers, and device issues. */
export interface ScannerSummaryDto {
  scansToday: number;
  failedToday: number;
  verifiedToday: number;
  openIssues: number;
}

export async function getScannerLive(): Promise<{ devices: ScannerDeviceDto[]; logs: ScannerFeedDto[]; summary: ScannerSummaryDto }> {
  const startOfDay = startOfIstDay();

  const FAILED = { 'metadata.verdict': { $in: ['reject', 'duplicate'] } };
  const [scansToday, failedToday, verifiedToday, openIssues] = await Promise.all([
    HHDScannedItem.countDocuments({ scannedAt: { $gte: startOfDay } }),
    HHDScannedItem.countDocuments({ scannedAt: { $gte: startOfDay }, ...FAILED }),
    HHDAssignOrder.countDocuments({ scannedAt: { $gte: startOfDay } }),
    HSDDeviceIssue.countDocuments({ status: { $ne: 'resolved' } }),
  ]);

  const [registered, production, scans, handovers, issues, counts] = await Promise.all([
    DarkstoreDevice.find({}).sort({ last_seen: -1 }).limit(50).lean(),
    ProductionHSDDevice.find({}).sort({ updatedAt: -1 }).limit(50).lean(),
    HHDScannedItem.find({}).sort({ scannedAt: -1 }).limit(40).lean(),
    HHDAssignOrder.find({ scannedAt: { $exists: true, $ne: null } }).sort({ scannedAt: -1 }).limit(20).lean(),
    HSDDeviceIssue.find({ status: { $ne: 'resolved' } }).sort({ createdAt: -1 }).limit(20).lean(),
    HHDScannedItem.aggregate<{ _id: string; count: number; last: Date }>([
      { $match: { scannedAt: { $gte: startOfDay }, deviceId: { $nin: [null, ...NO_DEVICE] } } },
      { $group: { _id: '$deviceId', count: { $sum: 1 }, last: { $max: '$scannedAt' } } },
    ]),
  ]);

  const scanOrderIds = [...new Set(scans.map((s) => s.orderId).filter((id): id is string => !!id))];
  const [scanHubs, names] = await Promise.all([
    scanOrderIds.length
      ? HHDAssignOrder.find({ orderId: { $in: scanOrderIds } }).select('orderId hub').lean()
      : Promise.resolve([] as Array<{ orderId: string; hub?: string }>),
    scannerOperatorNames([
      ...scans.map((s) => s.userId),
      ...handovers.map((h) => h.scannedBy || (h.userId ? String(h.userId) : '')),
      ...registered.map((d) => d.assigned_to),
      ...(production as Array<Record<string, unknown>>).map((d) => (d.assignedTo ? String(d.assignedTo) : '')),
      ...issues.map((i) => i.reported_by),
    ]),
  ]);
  const hubOf = new Map(scanHubs.filter((h) => h.hub).map((h) => [h.orderId, String(h.hub)]));
  const person = (id?: string | null, fallback = '—') => {
    const key = String(id ?? '').trim();
    return key ? names.get(key) ?? key : fallback;
  };

  const today = new Map(counts.map((row) => [String(row._id), row]));
  const devices = new Map<string, ScannerDeviceDto>();

  const put = (id: string, row: { store: string; operator: string; network: string; last: Date | null; explicit?: string }) => {
    if (!id) return;
    const count = today.get(id)?.count ?? 0;
    const last = row.last || today.get(id)?.last || null;
    const label = deviceHealth(last, row.explicit);
    devices.set(id, {
      id,
      store: row.store,
      operator: row.operator,
      lastActivity: stamp(last),
      network: row.network,
      lastSync: stamp(last),
      scansToday: String(count),
      status: { label, tone: scannerTone(label) },
    });
  };

  for (const device of registered) {
    put(String(device.device_id), {
      store: device.store_id || '—',
      operator: person(device.assigned_to, 'Unassigned'),
      network: device.firmware_version ? `FW ${device.firmware_version}` : '—',
      last: device.last_seen ? new Date(device.last_seen) : null,
      explicit: device.status,
    });
  }

  for (const device of production as Array<Record<string, unknown>>) {
    const id = String(device.deviceId || '');
    put(id, {
      store: String(device.store_id || '—'),
      operator: person(device.assignedTo ? String(device.assignedTo) : '', 'Unassigned'),
      network: 'HSD',
      last: device.updatedAt ? new Date(String(device.updatedAt)) : device.lastAssigned ? new Date(String(device.lastAssigned)) : null,
      explicit: String(device.status || ''),
    });
  }

  for (const [id, row] of today) {
    if (devices.has(id)) continue;
    put(id, { store: '—', operator: 'Scanner', network: 'Live', last: row.last ? new Date(row.last) : null, explicit: 'online' });
  }

  const logs: Array<{ at: number; row: ScannerFeedDto }> = [];

  for (const scan of scans) {
    const verdict = String((scan.metadata as { verdict?: string } | undefined)?.verdict || '').toLowerCase();
    const failed = verdict === 'reject' || verdict === 'duplicate';
    const at = new Date(scan.scannedAt || scan.createdAt).getTime();
    logs.push({
      at: Number.isFinite(at) ? at : 0,
      row: {
      id: String(scan._id),
      time: stamp(scan.scannedAt || scan.createdAt),
      store: (scan.orderId && hubOf.get(scan.orderId)) || '—',
      operator: person(scan.userId),
      action: failed ? `Item scan · ${verdict === 'duplicate' ? 'duplicate' : 'rejected'}` : 'Item scan',
      reference: [scan.barcodeData, scan.orderId].filter(Boolean).join(' · ') || '—',
      device: deviceLabel(scan.deviceId),
      status: { label: failed ? 'Failed' : 'OK', tone: failed ? 'red' : 'green' },
      tab: failed ? 'Exceptions' : 'Scan activity',
      at: isoOf(scan.scannedAt || scan.createdAt),
    },
    });
  }

  for (const handover of handovers) {
    const at = new Date(handover.scannedAt || handover.updatedAt).getTime();
    logs.push({
      at: Number.isFinite(at) ? at : 0,
      row: {
      id: `handover-${handover.orderId}`,
      time: stamp(handover.scannedAt || handover.updatedAt),
      store: handover.hub || '—',
      operator: person(handover.scannedBy || (handover.userId ? String(handover.userId) : '')),
      action: 'Order verify',
      reference: handover.bagId ? `${handover.bagId} · ${handover.orderId}` : handover.orderId,
      device: deviceLabel(handover.deviceId),
      status: { label: 'Verified', tone: 'green' },
      tab: 'Scan activity',
      at: isoOf(handover.scannedAt || handover.updatedAt),
    },
    });
  }

  for (const issue of issues) {
    const at = new Date(issue.createdAt).getTime();
    logs.push({
      at: Number.isFinite(at) ? at : 0,
      row: {
      id: String(issue._id),
      time: stamp(issue.createdAt),
      store: issue.store_id || '—',
      operator: person(issue.reported_by),
      action: issue.issue_type || 'Device issue',
      reference: issue.description || issue.device_id || '—',
      device: deviceLabel(issue.device_id),
      status: { label: 'Open', tone: 'red' },
      tab: 'Exceptions',
      at: isoOf(issue.createdAt),
    },
    });
  }

  logs.sort((a, b) => b.at - a.at);
  return {
    devices: Array.from(devices.values()),
    logs: logs.map((entry) => entry.row),
    summary: { scansToday, failedToday, verifiedToday, openIssues },
  };
}

