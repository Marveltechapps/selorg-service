import mongoose, { type PipelineStage } from 'mongoose';
import { Order } from '../orders/order.model';
import { WorldlinePayment } from '../payments/worldline-payment.model';

/**
 * Customer payments are derived from `customer_orders` (the source of truth for payment state),
 * enriched with the customer, the assigned rider and the latest Worldline attempt.
 */

export type PaymentTab = 'success' | 'pending' | 'failed';

const ORDER_PAYMENT_STATUSES: Record<PaymentTab, string[]> = {
  success: ['paid'],
  pending: ['pending', 'cod_pending'],
  failed: ['failed'],
};

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function startOfIstDay(daysAgo = 0): Date {
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const midnightIstAsUtc = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate() - daysAgo);
  return new Date(midnightIstAsUtc - IST_OFFSET_MS);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toTab(paymentStatus: string): PaymentTab {
  if (paymentStatus === 'paid') return 'success';
  if (paymentStatus === 'failed') return 'failed';
  return 'pending';
}

function toMethod(
  methodType: string | undefined,
  instrument?: string,
  displayLabel?: string,
): string {
  const inst = String(instrument || '').toLowerCase();
  const label = String(displayLabel || '').toLowerCase();
  if (inst === 'credit_card' || inst === 'debit_card' || inst === 'card' || label.includes('card')) {
    return 'card';
  }
  if (
    ['upi', 'phonepe', 'gpay', 'paytm', 'bhim', 'amazon_pay'].includes(inst) ||
    (label.includes('upi') && !label.includes('card'))
  ) {
    return 'upi';
  }
  if (!methodType || methodType === 'cash') return 'cod';
  // "digital" with no instrument hint stays online generic — do not force UPI.
  if (methodType === 'digital') return 'digital';
  return methodType;
}

function buildBaseMatch(filters: Record<string, string>): Record<string, unknown> {
  const match: Record<string, unknown> = {};
  if (filters.customerId && mongoose.isValidObjectId(filters.customerId)) {
    match.userId = new mongoose.Types.ObjectId(filters.customerId);
  }
  if (filters.storeId && mongoose.isValidObjectId(filters.storeId)) {
    match.storeId = new mongoose.Types.ObjectId(filters.storeId);
  }
  if (filters.method) {
    match['paymentMethod.methodType'] = filters.method === 'cod' ? 'cash' : filters.method;
  }
  const q = (filters.q || filters.search || '').trim();
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    match.$or = [{ orderNumber: rx }, { customerName: rx }, { customerPhone: rx }];
  }
  const from = filters.from ? new Date(filters.from) : null;
  const to = filters.to ? new Date(filters.to) : null;
  if ((from && !Number.isNaN(from.getTime())) || (to && !Number.isNaN(to.getTime()))) {
    const range: Record<string, Date> = {};
    if (from && !Number.isNaN(from.getTime())) range.$gte = from;
    if (to && !Number.isNaN(to.getTime())) range.$lte = to;
    match.createdAt = range;
  }
  return match;
}

const ENRICH_STAGES: PipelineStage.FacetPipelineStage[] = [
  {
    $lookup: {
      from: 'customer_users',
      localField: 'userId',
      foreignField: '_id',
      pipeline: [{ $project: { name: 1, email: 1, phoneNumber: 1 } }],
      as: 'customer',
    },
  },
  {
    $lookup: {
      from: 'picker_users',
      let: {
        riderOid: {
          $ifNull: ['$pickerId', { $convert: { input: '$riderId', to: 'objectId', onError: null, onNull: null } }],
        },
      },
      pipeline: [
        { $match: { $expr: { $eq: ['$_id', '$$riderOid'] } } },
        { $project: { name: 1, phone: 1, vehicleType: 1 } },
      ],
      as: 'rider',
    },
  },
  {
    $lookup: {
      from: 'worldline_payments',
      let: { oid: '$_id' },
      pipeline: [
        {
          $match: {
            $expr: {
              $or: [
                { $eq: ['$orderId', '$$oid'] },
                { $eq: [{ $toString: '$orderId' }, { $toString: '$$oid' }] },
              ],
            },
          },
        },
        {
          $addFields: {
            hasGatewayId: {
              $cond: [
                {
                  $or: [
                    { $gt: [{ $strLenCP: { $ifNull: ['$tpslTxnId', ''] } }, 0] },
                    { $gt: [{ $strLenCP: { $ifNull: ['$bankTxnId', ''] } }, 0] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
        { $sort: { hasGatewayId: -1, attemptNo: -1 } },
        { $limit: 1 },
        { $project: { txnId: 1, tpslTxnId: 1, bankTxnId: 1, status: 1, statusMessage: 1, attemptNo: 1 } },
      ],
      as: 'gateway',
    },
  },
];

interface EnrichedOrder {
  _id: mongoose.Types.ObjectId;
  orderNumber: string;
  status: string;
  paymentStatus: string;
  paymentMethod?: { methodType?: string; displayLabel?: string; instrument?: string };
  totalBill: number;
  walletDeduction?: number;
  onlineAmountDue?: number;
  codCollectedAmount?: number | null;
  refundStatus?: string;
  refundAmount?: number;
  customerName?: string;
  customerPhone?: string;
  userId?: mongoose.Types.ObjectId;
  riderId?: string | null;
  pickerId?: mongoose.Types.ObjectId | null;
  adminFulfillment?: { riderName?: string };
  createdAt: Date;
  updatedAt: Date;
  customer: Array<{ _id: mongoose.Types.ObjectId; name?: string; email?: string; phoneNumber?: string }>;
  rider: Array<{ _id: mongoose.Types.ObjectId; name?: string; phone?: string; vehicleType?: string }>;
  gateway: Array<{ txnId?: string; tpslTxnId?: string; bankTxnId?: string; status?: string; statusMessage?: string; attemptNo?: number }>;
}

function toPaymentRow(o: EnrichedOrder) {
  const customer = o.customer[0];
  const rider = o.rider[0];
  const gw = o.gateway[0];
  const riderName = rider?.name || o.adminFulfillment?.riderName || '';
  return {
    id: String(o._id),
    orderId: String(o._id),
    orderNumber: o.orderNumber,
    orderStatus: o.status,
    status: toTab(o.paymentStatus),
    paymentStatus: o.paymentStatus,
    amount: o.totalBill,
    walletAmount: o.walletDeduction ?? 0,
    onlineAmount: o.onlineAmountDue ?? 0,
    codCollectedAmount: o.codCollectedAmount ?? null,
    refundStatus: o.refundStatus ?? 'none',
    refundAmount: o.refundAmount ?? 0,
    methodType: toMethod(o.paymentMethod?.methodType, o.paymentMethod?.instrument, o.paymentMethod?.displayLabel),
    methodLabel: o.paymentMethod?.displayLabel || '',
    customerId: customer ? String(customer._id) : o.userId ? String(o.userId) : '',
    customerName: o.customerName || customer?.name || 'Unknown customer',
    customerEmail: customer?.email || '',
    customerPhone: o.customerPhone || customer?.phoneNumber || '',
    riderId: rider ? String(rider._id) : o.riderId || '',
    riderName,
    riderPhone: rider?.phone || '',
    gatewayRef: [gw?.tpslTxnId, gw?.bankTxnId, gw?.txnId].find((value) => typeof value === 'string' && value.trim()) || '',
    merchantTxnId: gw?.txnId || '',
    gatewayStatus: gw?.status || '',
    gatewayMessage: gw?.statusMessage || '',
    gatewayAttempts: gw?.attemptNo ?? 0,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

async function ordersMatchingGatewayRef(q: string): Promise<mongoose.Types.ObjectId[]> {
  const rx = new RegExp(escapeRegex(q), 'i');
  const hits = await WorldlinePayment.find({
    $or: [{ txnId: rx }, { tpslTxnId: rx }, { bankTxnId: rx }],
  }).select('orderId').limit(200).lean();
  return hits
    .map((hit) => hit.orderId)
    .filter((id): id is mongoose.Types.ObjectId => mongoose.isValidObjectId(String(id ?? '')))
    .map((id) => new mongoose.Types.ObjectId(String(id)));
}

export async function listCustomerPayments(filters: Record<string, string> = {}) {
  const page = Math.max(1, parseInt(filters.page) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(filters.limit) || 50));
  const baseMatch = buildBaseMatch(filters);
  const q = (filters.q || filters.search || '').trim();
  if (q) {
    const gatewayOrderIds = await ordersMatchingGatewayRef(q);
    if (gatewayOrderIds.length) {
      const current = Array.isArray(baseMatch.$or) ? baseMatch.$or : [];
      baseMatch.$or = [...current, { _id: { $in: gatewayOrderIds } }];
    }
  }

  const tab = (filters.status || '').toLowerCase();
  const listMatch = { ...baseMatch };
  if (tab === 'success' || tab === 'completed') listMatch.paymentStatus = { $in: ORDER_PAYMENT_STATUSES.success };
  else if (tab === 'pending') listMatch.paymentStatus = { $in: ORDER_PAYMENT_STATUSES.pending };
  else if (tab === 'failed') listMatch.paymentStatus = { $in: ORDER_PAYMENT_STATUSES.failed };

  const [listResult, countsResult] = await Promise.all([
    Order.aggregate<{ items: EnrichedOrder[]; total: Array<{ n: number }> }>([
      { $match: listMatch },
      { $sort: { createdAt: -1 } },
      {
        $facet: {
          items: [{ $skip: (page - 1) * limit }, { $limit: limit }, ...ENRICH_STAGES],
          total: [{ $count: 'n' }],
        },
      },
    ]),
    Order.aggregate<{ _id: string; count: number; amount: number }>([
      { $match: baseMatch },
      { $group: { _id: '$paymentStatus', count: { $sum: 1 }, amount: { $sum: '$totalBill' } } },
    ]),
  ]);

  const counts = { all: 0, success: 0, pending: 0, failed: 0 };
  const amounts = { all: 0, success: 0, pending: 0, failed: 0 };
  for (const row of countsResult) {
    const t = toTab(row._id);
    counts[t] += row.count;
    amounts[t] += row.amount;
    counts.all += row.count;
    amounts.all += row.amount;
  }

  const facet = listResult[0] ?? { items: [], total: [] };
  return {
    items: facet.items.map(toPaymentRow),
    total: facet.total[0]?.n ?? 0,
    page,
    limit,
    counts,
    amounts,
  };
}

export async function getCustomerPaymentById(id: string) {
  const match = mongoose.isValidObjectId(id)
    ? { _id: new mongoose.Types.ObjectId(id) }
    : { orderNumber: id };
  const rows = await Order.aggregate<EnrichedOrder>([{ $match: match }, { $limit: 1 }, ...ENRICH_STAGES]);
  return rows[0] ? toPaymentRow(rows[0]) : null;
}

export async function getCustomerPaymentsSummary(filters: Record<string, string> = {}) {
  const baseMatch = buildBaseMatch(filters);
  const todayStart = startOfIstDay(0);
  const yesterdayStart = startOfIstDay(1);

  const [result] = await Order.aggregate<{
    today: Array<{ amount: number; count: number }>;
    yesterday: Array<{ amount: number }>;
    pending: Array<{ amount: number; count: number; cod: number; online: number }>;
    overall: Array<{ total: number; failed: number; success: number; codCollected: number }>;
  }>([
    { $match: baseMatch },
    {
      $facet: {
        today: [
          { $match: { paymentStatus: 'paid', createdAt: { $gte: todayStart } } },
          { $group: { _id: null, amount: { $sum: '$totalBill' }, count: { $sum: 1 } } },
        ],
        yesterday: [
          { $match: { paymentStatus: 'paid', createdAt: { $gte: yesterdayStart, $lt: todayStart } } },
          { $group: { _id: null, amount: { $sum: '$totalBill' } } },
        ],
        pending: [
          { $match: { paymentStatus: { $in: ORDER_PAYMENT_STATUSES.pending }, status: { $ne: 'cancelled' } } },
          {
            $group: {
              _id: null,
              amount: { $sum: '$totalBill' },
              count: { $sum: 1 },
              cod: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'cod_pending'] }, '$totalBill', 0] } },
              online: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'pending'] }, '$totalBill', 0] } },
            },
          },
        ],
        overall: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              failed: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'failed'] }, 1, 0] } },
              success: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, 1, 0] } },
              codCollected: {
                $sum: {
                  $cond: [
                    { $and: [{ $eq: ['$paymentStatus', 'paid'] }, { $eq: ['$paymentMethod.methodType', 'cash'] }] },
                    '$totalBill',
                    0,
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ]);

  const today = result?.today[0] ?? { amount: 0, count: 0 };
  const yesterdayAmount = result?.yesterday[0]?.amount ?? 0;
  const pending = result?.pending[0] ?? { amount: 0, count: 0, cod: 0, online: 0 };
  const overall = result?.overall[0] ?? { total: 0, failed: 0, success: 0, codCollected: 0 };

  return {
    totalReceivedToday: today.amount,
    successfulPaymentsToday: today.count,
    totalReceivedChangePercent: yesterdayAmount > 0 ? ((today.amount - yesterdayAmount) / yesterdayAmount) * 100 : 0,
    pendingSettlementsAmount: pending.amount,
    pendingSettlementsCount: pending.count,
    pendingCodAmount: pending.cod,
    codCollectedAmount: overall.codCollected,
    pendingOnlineAmount: pending.online,
    failedPaymentsCount: overall.failed,
    failedPaymentsRatePercent: overall.total > 0 ? (overall.failed / overall.total) * 100 : 0,
    successfulPaymentsCount: overall.success,
    totalPaymentsCount: overall.total,
  };
}
