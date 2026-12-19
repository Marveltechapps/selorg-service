import mongoose from 'mongoose';
import {
  Invoice, PaymentRecord, FinanceSummary, LiveTransaction,
  FinanceVendorPayment, FinanceVendorInvoice, RefundRequest, ChargebackCase,
  ReconciliationRun, ReconciliationException, LedgerEntry, JournalEntry,
  FinanceAlert, ApprovalTask, TaxRule, PayoutSchedule, CommissionSlab,
  ReconciliationRule, RefundPolicy, InvoiceSettingsConfig, PaymentTerm,
  FinancialLimit, FinancialYearConfig, CustomerPayment,
} from './finance.models';
import { PickerAttendance, PickerTransaction, PickerWithdrawalRequest } from '../picker/picker.models';
import { getEarningsSummary, getWalletBalance } from '../picker/picker.dashboard.service';
import { AppError } from '../../utils/AppError';
import { Order } from '../orders/order.model';
import { RefundRequest as CustomerRefund } from '../orders/refund-request.model';
import { creditWallet } from '../wallet/wallet.service';
import { dispatchOriginalSourceRefund, verifySupportBankAccount, type BankAccountInput } from '../payments/refund-dispatch.service';
import { CustomerUser } from '../auth/auth.model';
import { WalletTransaction } from '../wallet/wallet-transaction.model';
import { Notification } from '../notifications/notifications.model';
import { CATEGORIES } from '../notifications/notifications.constants';
import { orderRealtime } from '../../realtime/orderRealtime';
import { logger } from '../../utils/logger';
import * as customerPayments from './customer-payments.service';
import { brandText } from '../../config/brand';

function genId(prefix: string) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`; }

// ─── Finance Dashboard ────────────────────────────────────────────────────────

export async function getFinanceSummary(filters: Record<string, string> = {}) {
  return customerPayments.getCustomerPaymentsSummary(filters);
}

export async function getPaymentMethodSplit(entityId?: string) {
  const match: any = {};
  if (entityId) match.entityId = entityId;
  const result = await PaymentRecord.aggregate([
    { $match: match },
    { $group: { _id: '$methodType', count: { $sum: 1 }, total: { $sum: '$amount' } } },
  ]);
  return result.map((r: any) => ({ method: r._id, count: r.count, total: r.total }));
}

export async function getLiveTransactions(entityId?: string, limit = 20) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return LiveTransaction.find(query).sort({ createdAt: -1 }).limit(limit).lean();
}

export async function getDailyMetrics(entityId?: string, days = 30) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const match: any = { createdAt: { $gte: since } };
  if (entityId) match.entityId = entityId;
  const result = await CustomerPayment.aggregate([
    { $match: match },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, total: { $sum: '$amount' }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  return result;
}

export async function getGatewayStatus() {
  const result = await PaymentRecord.aggregate([
    { $group: { _id: null, total: { $sum: 1 }, success: { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } } } },
  ]);
  const stats = result[0] || { total: 0, success: 0, failed: 0 };
  return [{ gateway: 'default', status: 'operational', successRate: stats.total > 0 ? (stats.success / stats.total) * 100 : 100, ...stats }];
}

export async function getHourlyTrends(entityId?: string) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const match: any = { createdAt: { $gte: since } };
  if (entityId) match.entityId = entityId;
  const result = await CustomerPayment.aggregate([
    { $match: match },
    { $group: { _id: { $hour: '$createdAt' }, total: { $sum: '$amount' }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  return result;
}

export async function getWalletLiability(entityId?: string) {
  return { totalLiability: 0, activeWallets: 0, frozenAmount: 0, entityId };
}

export async function exportFinanceReport(filters: Record<string, unknown>) {
  return { exportId: genId('EXP'), status: 'queued', filters };
}

// ─── Customer Payments ────────────────────────────────────────────────────────

export async function listCustomerPayments(filters: Record<string, string> = {}) {
  return customerPayments.listCustomerPayments(filters);
}

export async function getCustomerPaymentById(paymentId: string) {
  return customerPayments.getCustomerPaymentById(paymentId);
}

export async function retryCustomerPayment(paymentId: string) {
  return CustomerPayment.findByIdAndUpdate(paymentId, { status: 'pending' }, { new: true }).lean();
}

// ─── Vendor Payments ──────────────────────────────────────────────────────────

export async function getVendorPaymentsSummary(hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  const [total, pending, completed, failed] = await Promise.all([
    FinanceVendorPayment.countDocuments(query),
    FinanceVendorPayment.countDocuments({ ...query, status: 'pending' }),
    FinanceVendorPayment.countDocuments({ ...query, status: 'completed' }),
    FinanceVendorPayment.countDocuments({ ...query, status: 'failed' }),
  ]);
  const amtResult = await FinanceVendorPayment.aggregate([{ $match: query }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  return { total, pending, completed, failed, totalAmount: amtResult[0]?.total || 0 };
}

export async function listVendorInvoices(filters: Record<string, string> = {}, hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  if (filters.vendorId) query.vendorId = filters.vendorId;
  if (filters.status) query.status = filters.status;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    FinanceVendorInvoice.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    FinanceVendorInvoice.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function getVendorInvoiceById(invoiceId: string) {
  return FinanceVendorInvoice.findById(invoiceId).lean();
}

export async function approveVendorInvoice(invoiceId: string, approvedBy: string) {
  return FinanceVendorInvoice.findByIdAndUpdate(invoiceId, { status: 'approved', approvedBy }, { new: true }).lean();
}

export async function bulkApproveVendorInvoices(invoiceIds: string[], approvedBy: string) {
  await FinanceVendorInvoice.updateMany({ _id: { $in: invoiceIds } }, { status: 'approved', approvedBy });
  return { approved: invoiceIds.length };
}

export async function rejectVendorInvoice(invoiceId: string, rejectedBy: string, reason: string) {
  return FinanceVendorInvoice.findByIdAndUpdate(invoiceId, { status: 'rejected', rejectedBy, rejectionReason: reason }, { new: true }).lean();
}

export async function markVendorInvoicePaid(invoiceId: string) {
  return FinanceVendorInvoice.findByIdAndUpdate(invoiceId, { status: 'paid', paidAt: new Date() }, { new: true }).lean();
}

export async function uploadVendorInvoice(data: Record<string, unknown>, hubKey?: string) {
  const invoiceNumber = genId('VINV');
  return FinanceVendorInvoice.create({ invoiceNumber, ...data, hubKey });
}

export async function listVendorPayments(filters: Record<string, string> = {}, hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  if (filters.vendorId) query.vendorId = filters.vendorId;
  if (filters.status) query.status = filters.status;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    FinanceVendorPayment.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    FinanceVendorPayment.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function getVendorPaymentById(paymentId: string) {
  return FinanceVendorPayment.findOne({ paymentId }).lean();
}

export async function createVendorPayment(data: Record<string, unknown>, hubKey?: string) {
  const paymentId = genId('FPAY');
  return FinanceVendorPayment.create({ paymentId, ...data, hubKey });
}

export async function advanceVendorPaymentWorkflow(paymentId: string, step: string) {
  return FinanceVendorPayment.findOneAndUpdate({ paymentId }, { workflowStep: step }, { new: true }).lean();
}

export async function cancelVendorPayment(paymentId: string) {
  return FinanceVendorPayment.findOneAndUpdate({ paymentId }, { status: 'cancelled' }, { new: true }).lean();
}

export async function getFinanceVendors(hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  return FinanceVendorPayment.distinct('vendorId', query);
}

// ─── Picker Withdrawals ───────────────────────────────────────────────────────

export async function listPickerWithdrawals(filters: Record<string, string> = {}) {
  const query: any = {};
  if (filters.status) query.status = filters.status;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    RefundRequest.find({ ...query, reason: 'withdrawal' }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    RefundRequest.countDocuments({ ...query, reason: 'withdrawal' }),
  ]);
  return { items, total, page, limit };
}

export async function getPickerWithdrawalById(id: string) {
  return RefundRequest.findById(id).lean();
}

export async function updatePickerWithdrawal(id: string, update: Record<string, unknown>) {
  return RefundRequest.findByIdAndUpdate(id, update, { new: true }).lean();
}

export async function getPickerEarningsBreakdown(pickerId: string) {
  const summary = await getEarningsSummary(pickerId, { period: 'week' });
  const withdrawn = await PickerWithdrawalRequest.aggregate<{ total: number }>([
    { $match: { userId: new mongoose.Types.ObjectId(pickerId), status: { $in: ['PAID', 'APPROVED'] } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return {
    pickerId,
    totalEarned: summary.total,
    totalWithdrawn: Math.round(withdrawn[0]?.total || 0),
    pending: summary.nextPayout?.amount ?? 0,
    breakdown: summary.breakdown,
  };
}

export async function getPickerWalletBalance(pickerId: string) {
  const wallet = await getWalletBalance(pickerId);
  return {
    pickerId,
    balance: wallet.availableBalance,
    availableBalance: wallet.availableBalance,
    pendingBalance: wallet.pendingBalance,
    reservedBalance: wallet.reservedBalance,
    totalEarnings: wallet.totalEarnings,
    currency: wallet.currency,
  };
}

export async function listAllPickerTransactions(filters: Record<string, string> = {}) {
  const page = Math.max(1, parseInt(filters.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(filters.limit || '50', 10) || 50));
  const query: Record<string, unknown> = {};
  if (filters.pickerId && mongoose.isValidObjectId(filters.pickerId)) {
    query.userId = new mongoose.Types.ObjectId(filters.pickerId);
  }
  const [items, total] = await Promise.all([
    PickerTransaction.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    PickerTransaction.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function getPickerAttendance(filters: Record<string, string> = {}) {
  const query: Record<string, unknown> = {};
  if (filters.pickerId && mongoose.isValidObjectId(filters.pickerId)) {
    query.userId = new mongoose.Types.ObjectId(filters.pickerId);
  }
  const items = await PickerAttendance.find(query).sort({ punchIn: -1 }).limit(200).lean();
  return { items, total: items.length };
}

// ─── Refunds ──────────────────────────────────────────────────────────────────

export async function getWalletTransactions(filters: Record<string, string> = {}) {
  return { items: [], total: 0, page: 1, limit: 50 };
}

const PLACEHOLDER_EMAIL = /@selorg\.internal$/i;

/** Bank-refund id Finance can treat as "money was sent". The captured payment id is not that. */
function payoutReference(refund: Record<string, any>): string {
  const providerReference = String(refund.providerReference || '').trim();
  if (providerReference) return providerReference;
  const txn = String(refund.transactionId || '').trim();
  const source = String(refund.sourceTxnId || '').trim();
  if (!txn || txn === source) return '';
  if (refund.refundMethod === 'original_payment') return '';
  return txn;
}

function mapRefundForDashboard(refund: Record<string, any>) {
  const email = String(refund.customerEmail || '');
  return {
    id: String(refund._id),
    orderNumber: refund.orderNumber || '',
    customerName: refund.customerName || '',
    customerEmail: PLACEHOLDER_EMAIL.test(email) ? '' : email,
    customerPhone: refund.customerPhone || '',
    reason: refund.reasonText || refund.reason || '',
    amount: Number(refund.amount) || 0,
    status: refund.status === 'processed' ? 'completed' : refund.status,
    channel: refund.channel || '',
    refundMethod: refund.refundMethod || 'original_payment',
    paymentMethod: refund.paymentMethod || '',
    bankDetails: refund.bankDetails?.accountNumber ? refund.bankDetails : null,
    provider: refund.provider || '',
    providerReference: refund.providerReference || '',
    providerStatus: refund.providerStatus || '',
    directRefundError: refund.directRefundError || '',
    bankVerified: Boolean(refund.bankVerifiedAt),
    needsBankAccount: !refund.bankDetails?.accountNumber && (refund.refundMethod === 'bank_transfer' || Boolean(refund.directRefundError)),
    sourceTransactionId: refund.sourceTxnId || '',
    transactionReference: payoutReference(refund),
    rejectionReason: refund.rejectionReason || '',
    requestedAt: refund.requestedAt || refund.createdAt,
    createdAt: refund.createdAt || refund.requestedAt,
    completedAt: refund.completedAt,
  };
}

/** Fills blank customer and payment fields from the order and the wallet ledger. */
async function presentRefunds(rows: Array<Record<string, any>>) {
  const customerIds = [...new Set(rows.map((row) => String(row.customerId || '')).filter((id) => mongoose.isValidObjectId(id)))];
  const orderNumbers = [...new Set(rows.map((row) => String(row.orderNumber || '')).filter(Boolean))];
  const orderIds = [...new Set(rows.map((row) => String(row.orderId || '')).filter((id) => mongoose.isValidObjectId(id)))];
  const referenceIds = [...new Set(rows.flatMap((row) => [
    row.transactionId,
    row.providerReference,
    `dash-refund-${row._id}`,
    String(row._id),
    row.orderId ? `cancel-${row.orderId}` : '',
    row.orderId ? `cancel-wallet-${row.orderId}` : '',
  ].filter(Boolean).map(String)))];

  const [customers, orders, walletTxns] = await Promise.all([
    customerIds.length
      ? CustomerUser.find({ _id: { $in: customerIds } }).select('name email phoneNumber').lean()
      : [],
    orderNumbers.length || orderIds.length
      ? Order.find({ $or: [...(orderNumbers.length ? [{ orderNumber: { $in: orderNumbers } }] : []), ...(orderIds.length ? [{ _id: { $in: orderIds } }] : [])] })
        .select('orderNumber customerName customerPhone paymentMethod')
        .lean()
      : [],
    referenceIds.length
      ? WalletTransaction.find({ source: 'refund', referenceId: { $in: referenceIds } }).select('referenceId').lean()
      : [],
  ]);

  const customerById = new Map(customers.map((customer) => [String(customer._id), customer]));
  const orderByNumber = new Map(orders.map((order) => [order.orderNumber, order]));
  const orderById = new Map(orders.map((order) => [String(order._id), order]));
  const walletRefs = new Set(walletTxns.map((txn) => txn.referenceId).filter(Boolean));

  return rows.map((row) => {
    const customer = customerById.get(String(row.customerId || ''));
    const order = orderByNumber.get(String(row.orderNumber || '')) || orderById.get(String(row.orderId || ''));
    const mapped = mapRefundForDashboard({
      ...row,
      customerName: row.customerName && row.customerName !== 'Customer' ? row.customerName : customer?.name || order?.customerName || row.customerName,
      customerEmail: PLACEHOLDER_EMAIL.test(String(row.customerEmail || '')) ? customer?.email || '' : row.customerEmail || customer?.email || '',
      customerPhone: row.customerPhone || customer?.phoneNumber || order?.customerPhone || '',
      paymentMethod: order?.paymentMethod?.methodType || '',
    });
    if (!mapped.transactionReference) {
      const candidates = [`dash-refund-${row._id}`, String(row._id), row.orderId ? `cancel-${row.orderId}` : '', row.orderId ? `cancel-wallet-${row.orderId}` : ''];
      mapped.transactionReference = candidates.find((ref) => ref && walletRefs.has(ref)) || '';
    }
    return mapped;
  });
}

/** In-app inbox notification for the customer; never fails the refund action itself. */
async function notifyRefundCustomer(refund: Record<string, any>, title: string, body: string): Promise<void> {
  try {
    const customerId = String(refund.customerId ?? '');
    if (!mongoose.isValidObjectId(customerId) || !(await CustomerUser.exists({ _id: customerId }))) return;
    const created = await Notification.create({
      userId: new mongoose.Types.ObjectId(customerId),
      title,
      body,
      read: false,
      category: CATEGORIES.ORDER,
      data: { refundId: String(refund._id), orderNumber: refund.orderNumber, type: 'refund_update', status: refund.status },
      dedupeKey: `refund:${String(refund._id)}:${refund.status}`,
      deliveryStatus: 'pending',
    });
    orderRealtime.publishInboxNotification(customerId, created);
  } catch (err) {
    logger.warn('Refund notification failed', { refundId: String(refund._id), error: (err as Error).message });
  }
}

const rupees = (amount: unknown) => `₹${(Number(amount) || 0).toLocaleString('en-IN')}`;

async function notifyRefundCompleted(refund: Record<string, any>): Promise<void> {
  const where = refund.refundMethod === 'wallet' ? brandText('your Selorg Wallet') : refund.refundMethod === 'bank_transfer' ? 'your bank account' : 'your original payment method';
  await notifyRefundCustomer(refund, 'Refund processed', `${rupees(refund.amount)} for order ${refund.orderNumber} has been refunded to ${where}.`);
}

async function syncOrderRefundStatus(orderId: unknown, orderNumber: string, refundStatus: 'pending' | 'processed') {
  const match: Record<string, unknown>[] = [];
  if (orderId && mongoose.Types.ObjectId.isValid(String(orderId))) match.push({ _id: orderId });
  if (orderNumber) match.push({ orderNumber });
  if (match.length === 0) return;
  await Order.updateOne({ $or: match }, { $set: { refundStatus } });
  if (refundStatus === 'processed' && orderId && mongoose.Types.ObjectId.isValid(String(orderId))) {
    const { considerTipReversal } = await import('../rider-earnings/tip.service');
    await considerTipReversal(String(orderId), 'Customer refund processed');
  }
}

export async function getRefundsSummary(_entityId?: string) {
  const grouped = await CustomerRefund.aggregate<{ _id: string; n: number; amt: number }>([
    { $group: { _id: '$status', n: { $sum: 1 }, amt: { $sum: '$amount' } } },
  ]);
  const bucket = (status: string) => grouped.find((row) => row._id === status) ?? { n: 0, amt: 0 };
  const pending = bucket('pending');
  const approved = bucket('approved');
  const rejected = bucket('rejected');
  const escalated = bucket('escalated');
  const completedCount = bucket('completed').n + bucket('processed').n;
  const completedAmount = (bucket('completed').amt || 0) + (bucket('processed').amt || 0);
  return {
    total: grouped.reduce((sum, row) => sum + row.n, 0),
    pending: pending.n,
    approved: approved.n,
    completed: completedCount,
    rejected: rejected.n,
    escalated: escalated.n,
    pendingAmount: pending.amt || 0,
    approvedAmount: approved.amt || 0,
    completedAmount,
    rejectedAmount: rejected.amt || 0,
    escalatedAmount: escalated.amt || 0,
  };
}

export async function getRefundQueue(filters: Record<string, string> = {}, _entityId?: string) {
  const query: Record<string, unknown> = {};
  if (filters.status && filters.status !== 'all') {
    query.status = filters.status === 'completed' ? { $in: ['completed', 'processed'] } : filters.status;
  }
  const page = Math.max(1, parseInt(filters.page) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(filters.limit) || 50));
  const [rows, total] = await Promise.all([
    CustomerRefund.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CustomerRefund.countDocuments(query),
  ]);
  return { items: await presentRefunds(rows as Array<Record<string, any>>), total, page, limit };
}

export async function getChargebacks(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return ChargebackCase.find(query).sort({ createdAt: -1 }).lean();
}

export async function getRefundById(id: string) {
  const refund = await CustomerRefund.findById(id).lean();
  if (!refund) return null;
  const [presented] = await presentRefunds([refund as Record<string, any>]);
  return presented;
}

/** Sign-off only: no money moves until the refund is processed from the approved state. */
export async function approveRefund(id: string, approvedBy: string) {
  const refund = await CustomerRefund.findById(id);
  if (!refund) throw AppError.notFound('Refund');
  if (refund.status !== 'pending') throw AppError.badRequest(`Only pending refunds can be approved (this one is ${refund.status})`);
  refund.status = 'approved';
  refund.timeline.push({ status: 'approved', timestamp: new Date(), actor: approvedBy, note: 'Refund approved' });
  await refund.save();
  await notifyRefundCustomer(refund.toObject(), 'Refund approved', `Your ${rupees(refund.amount)} refund for order ${refund.orderNumber} is approved.`);
  return mapRefundForDashboard(refund.toObject());
}

export async function rejectRefund(id: string, rejectedBy: string, reason: string) {
  const refund = await CustomerRefund.findById(id);
  if (!refund) throw AppError.notFound('Refund');
  if (refund.status === 'completed' || refund.status === 'processed') throw AppError.badRequest('This refund is already finished');
  if (refund.status === 'rejected') throw AppError.badRequest('This refund is already rejected');
  if (refund.providerReference) throw AppError.badRequest('The bank refund is already in progress and can no longer be rejected');
  const why = String(reason || '').trim();
  if (!why) throw AppError.badRequest('A rejection reason is required');
  refund.status = 'rejected';
  refund.rejectionReason = why;
  refund.timeline.push({ status: 'rejected', timestamp: new Date(), actor: rejectedBy, note: why });
  await refund.save();
  await Order.updateOne(
    mongoose.Types.ObjectId.isValid(String(refund.orderId)) ? { _id: refund.orderId } : { orderNumber: refund.orderNumber },
    { $set: { refundStatus: 'rejected' } },
  );
  await notifyRefundCustomer(refund.toObject(), 'Refund request declined', `Your ${rupees(refund.amount)} refund for order ${refund.orderNumber} was declined: ${why}`);
  return mapRefundForDashboard(refund.toObject());
}

export async function initiateRefund(id: string, actorName: string) {
  const refund = await CustomerRefund.findById(id);
  if (!refund) throw AppError.notFound('Refund');
  if (refund.status === 'completed' || refund.status === 'processed' || refund.status === 'rejected') {
    throw AppError.badRequest('This refund is already finished');
  }

  if (refund.refundMethod === 'wallet') {
    const result = await creditWallet(String(refund.customerId), refund.amount, {
      source: 'refund',
      description: brandText(`Selorg Wallet refund for cancelled order ${refund.orderNumber || refund.orderId}`),
      referenceId: `dash-refund-${refund._id}`,
      referenceType: 'order',
    });
    if (result && 'error' in result) throw AppError.badRequest(result.error);
    refund.status = 'completed';
    refund.transactionId = `dash-refund-${refund._id}`;
    refund.processedAt = new Date();
    refund.completedAt = new Date();
    refund.timeline.push({ status: 'completed', timestamp: new Date(), actor: actorName, note: brandText('Credited to Selorg Wallet from the dashboard') });
    await refund.save();
    await syncOrderRefundStatus(refund.orderId, refund.orderNumber, 'processed');
    await notifyRefundCompleted(refund.toObject());
    return mapRefundForDashboard(refund.toObject());
  }

  if (refund.refundMethod === 'original_payment') {
    const sent = await dispatchOriginalSourceRefund(String(refund._id), actorName);
    const fresh = await CustomerRefund.findById(refund._id);
    if (sent.error) throw AppError.badRequest(sent.error);
    return mapRefundForDashboard((fresh || refund).toObject());
  }

  if (refund.refundMethod === 'bank_transfer') {
    if (!refund.bankDetails?.accountNumber) throw AppError.badRequest('Bank account details are missing');
    if (!refund.bankVerifiedAt) throw AppError.badRequest('Verify the bank account before queueing the transfer');
    if (refund.provider === 'manual_bank' && refund.status === 'approved') return mapRefundForDashboard(refund.toObject());
    const last4 = String(refund.bankDetails.accountNumber).slice(-4);
    const bankName = refund.bankDetails.bankName || 'the bank';
    refund.provider = 'manual_bank';
    refund.providerStatus = 'awaiting_transfer';
    refund.status = 'approved';
    refund.timeline.push({
      status: 'approved',
      timestamp: new Date(),
      actor: actorName,
      note: `Queued for a transfer to ${bankName} account ending ${last4}. This is not sent back through the original card or UPI payment.`,
    });
    await refund.save();
    await notifyRefundCustomer(
      refund.toObject(),
      'Refund approved',
      `Your ${rupees(refund.amount)} refund for order ${refund.orderNumber} is approved. We will transfer it to the bank account ending ${last4}.`,
    );
    return mapRefundForDashboard(refund.toObject());
  }

  if (refund.status === 'approved') return mapRefundForDashboard(refund.toObject());
  return approveRefund(id, actorName);
}

export async function markRefundCompleted(id: string, actorName = 'dashboard', reference = '') {
  const refund = await CustomerRefund.findById(id);
  if (!refund) throw AppError.notFound('Refund');
  if (refund.status === 'completed' || refund.status === 'processed' || refund.status === 'rejected') {
    throw AppError.badRequest('This refund is already finished');
  }
  if (refund.refundMethod === 'bank_transfer' && refund.status === 'pending') {
    throw AppError.badRequest('Initiate the bank transfer before marking it sent');
  }
  if (refund.refundMethod === 'original_payment' && !refund.providerReference) {
    throw AppError.badRequest('Send this refund through Worldline before marking it sent');
  }
  if (refund.status !== 'approved') throw AppError.badRequest('Approve the refund before marking it sent');
  const ref = String(reference || '').trim();
  if (ref) refund.transactionId = ref;
  if (!refund.providerReference && !refund.transactionId) throw AppError.badRequest('A transaction reference is required');
  refund.status = 'completed';
  refund.completedAt = new Date();
  refund.processedAt = refund.processedAt || new Date();
  refund.timeline.push({ status: 'completed', timestamp: new Date(), actor: actorName, note: `Refund marked sent (ref ${refund.providerReference || refund.transactionId})` });
  await refund.save();
  await syncOrderRefundStatus(refund.orderId, refund.orderNumber, 'processed');
  await notifyRefundCompleted(refund.toObject());
  return mapRefundForDashboard(refund.toObject());
}

// ─── Rider Cash ───────────────────────────────────────────────────────────────

export async function getRiderCashSummary() {
  const rows = await Order.aggregate<{ _id: string; amt: number; riders: string[] }>([
    { $match: { 'paymentMethod.methodType': 'cash', status: 'delivered' } },
    { $group: { _id: '$paymentStatus', amt: { $sum: '$totalBill' }, riders: { $addToSet: '$riderId' } } },
  ]);
  const bucket = (status: string) => rows.find((row) => row._id === status);
  const collected = bucket('paid');
  const pending = bucket('cod_pending');
  const riders = new Set([...(collected?.riders || []), ...(pending?.riders || [])].filter(Boolean));
  return {
    totalCollected: collected?.amt || 0,
    totalDeposited: 0,
    pendingDeposit: pending?.amt || 0,
    riders: riders.size,
  };
}

export async function getRiderPayouts(filters: Record<string, string> = {}) {
  return { items: [], total: 0, page: 1, limit: 50 };
}

export async function getCodReconciliation() {
  const [matched, unmatched] = await Promise.all([
    Order.countDocuments({ 'paymentMethod.methodType': 'cash', status: 'delivered', paymentStatus: 'paid' }),
    Order.countDocuments({ 'paymentMethod.methodType': 'cash', status: { $nin: ['cancelled'] }, paymentStatus: 'cod_pending' }),
  ]);
  return { matched, unmatched, total: matched + unmatched, items: [] };
}

export async function getRiderPaymentDetails(riderId: string) {
  return { riderId, collected: 0, deposited: 0, pending: 0, transactions: [] };
}

// ─── Reconciliation ───────────────────────────────────────────────────────────

export async function getAvailableGateways() {
  const merchant = String(process.env.WORLDLINE_MERCHANT_ID || process.env.WORLDLINE_MERCHANT_CODE || '').trim();
  const salt = String(process.env.WORLDLINE_SALT || '').trim();
  return [{ id: 'worldline', name: 'Worldline', status: merchant && salt ? 'active' : 'not_configured' }];
}

export async function recordVerifiedBankAccount(id: string, input: BankAccountInput, actorName: string) {
  const refund = await verifySupportBankAccount(id, input, actorName);
  return mapRefundForDashboard(refund.toObject());
}

export async function getReconSummary(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  const [total, running, completed, failed] = await Promise.all([
    ReconciliationRun.countDocuments(query),
    ReconciliationRun.countDocuments({ ...query, status: 'running' }),
    ReconciliationRun.countDocuments({ ...query, status: 'completed' }),
    ReconciliationRun.countDocuments({ ...query, status: 'failed' }),
  ]);
  return { total, running, completed, failed };
}

export async function getReconciliationExceptions(filters: Record<string, string> = {}, entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  if (filters.status) query.status = filters.status;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    ReconciliationException.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ReconciliationException.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function runReconciliation(data: Record<string, unknown>, entityId?: string) {
  const runId = genId('RECON');
  return ReconciliationRun.create({ runId, gateway: data.gateway || 'default', status: 'pending', entityId });
}

export async function getReconRunById(runId: string) {
  return ReconciliationRun.findOne({ runId }).lean();
}

export async function investigateException(exceptionId: string) {
  return ReconciliationException.findOneAndUpdate({ exceptionId }, { status: 'investigating' }, { new: true }).lean();
}

export async function resolveException(exceptionId: string, resolvedBy: string) {
  return ReconciliationException.findOneAndUpdate({ exceptionId }, { status: 'resolved', resolvedBy }, { new: true }).lean();
}

export async function getGatewayDetails(gatewayId: string) {
  return { id: gatewayId, name: gatewayId, status: 'active', successRate: 98.5, totalTransactions: 0 };
}

// ─── Ledger / Accounting ──────────────────────────────────────────────────────

export async function syncLedger(entityId?: string) {
  return { synced: true, entityId, timestamp: new Date() };
}

export async function getAccountingSummary(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  const result = await LedgerEntry.aggregate([{ $match: query }, { $group: { _id: null, totalDebit: { $sum: '$debit' }, totalCredit: { $sum: '$credit' }, balance: { $sum: '$balance' } } }]);
  return result[0] || { totalDebit: 0, totalCredit: 0, balance: 0 };
}

export async function getLedgerEntries(filters: Record<string, string> = {}, entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  if (filters.account) query.account = filters.account;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    LedgerEntry.find(query).sort({ entryDate: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    LedgerEntry.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function getAccounts(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return LedgerEntry.distinct('account', query);
}

export async function createJournalEntry(data: Record<string, unknown>, createdBy: string, entityId?: string) {
  const journalId = genId('JNL');
  return JournalEntry.create({ journalId, ...data, createdBy, entityId });
}

export async function getJournalEntryById(journalId: string) {
  return JournalEntry.findOne({ journalId }).lean();
}

// ─── Invoicing ────────────────────────────────────────────────────────────────

export async function getInvoiceSummary(entityId?: string) {
  const query: any = {};
  if (entityId) query.customerId = entityId;
  const [total, sent, paid, overdue, pending] = await Promise.all([
    Invoice.countDocuments(query),
    Invoice.countDocuments({ ...query, status: 'sent' }),
    Invoice.countDocuments({ ...query, status: 'paid' }),
    Invoice.countDocuments({ ...query, status: 'overdue' }),
    Invoice.countDocuments({ ...query, status: 'pending' }),
  ]);
  return { total, sent, paid, overdue, pending };
}

export async function listInvoices(filters: Record<string, string> = {}) {
  const query: any = {};
  if (filters.status) query.status = filters.status;
  if (filters.customerId) query.customerId = filters.customerId;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    Invoice.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Invoice.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function createInvoice(data: Record<string, unknown>) {
  const invoiceNumber = genId('INV');
  return Invoice.create({ invoiceNumber, ...data, status: 'draft' });
}

export async function getInvoiceById(invoiceId: string) {
  return Invoice.findById(invoiceId).lean();
}

export async function updateInvoiceStatus(invoiceId: string, status: string) {
  return Invoice.findByIdAndUpdate(invoiceId, { status }, { new: true }).lean();
}

export async function sendInvoice(invoiceId: string) {
  return Invoice.findByIdAndUpdate(invoiceId, { status: 'sent' }, { new: true }).lean();
}

export async function sendInvoiceReminder(invoiceId: string) {
  return Invoice.findByIdAndUpdate(invoiceId, { lastReminderAt: new Date() }, { new: true }).lean();
}

export async function markInvoicePaid(invoiceId: string) {
  return Invoice.findByIdAndUpdate(invoiceId, { status: 'paid' }, { new: true }).lean();
}

// ─── Finance Alerts ───────────────────────────────────────────────────────────

export async function listFinanceAlerts(filters: Record<string, string> = {}, entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  if (filters.status) query.status = filters.status;
  if (filters.priority) query.priority = filters.priority;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    FinanceAlert.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    FinanceAlert.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function getFinanceAlertById(alertId: string) {
  return FinanceAlert.findOne({ alertId }).lean();
}

export async function performAlertAction(alertId: string, action: string) {
  const update: any = {};
  if (action === 'acknowledge') update.status = 'acknowledged';
  else if (action === 'resolve') update.status = 'resolved';
  else if (action === 'dismiss') update.status = 'dismissed';
  return FinanceAlert.findOneAndUpdate({ alertId }, update, { new: true }).lean();
}

export async function clearResolvedAlerts(entityId?: string) {
  const query: any = { status: { $in: ['resolved', 'dismissed'] } };
  if (entityId) query.entityId = entityId;
  const result = await FinanceAlert.deleteMany(query);
  return { cleared: result.deletedCount };
}

// ─── Finance Analytics ────────────────────────────────────────────────────────

export async function getRevenueGrowth(filters: Record<string, string> = {}, entityId?: string) {
  const days = parseInt(filters.days) || 30;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const match: any = { createdAt: { $gte: since }, status: 'success' };
  if (entityId) match.entityId = entityId;
  const result = await CustomerPayment.aggregate([
    { $match: match },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, revenue: { $sum: '$amount' }, orders: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  return { data: result, period: `${days}d` };
}

export async function getCashFlow(filters: Record<string, string> = {}, entityId?: string) {
  return { inflow: 0, outflow: 0, net: 0, period: filters.period || '30d', entityId };
}

export async function getExpenseBreakdown(filters: Record<string, string> = {}, entityId?: string) {
  return { breakdown: [], total: 0, period: filters.period || '30d', entityId };
}

export async function exportAnalyticsReport(data: Record<string, unknown>) {
  return { exportId: genId('AEXP'), status: 'queued', ...data };
}

// ─── Approvals ────────────────────────────────────────────────────────────────

export async function getApprovalSummary(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  const [total, pending, approved, rejected] = await Promise.all([
    ApprovalTask.countDocuments(query),
    ApprovalTask.countDocuments({ ...query, status: 'pending' }),
    ApprovalTask.countDocuments({ ...query, status: 'approved' }),
    ApprovalTask.countDocuments({ ...query, status: 'rejected' }),
  ]);
  return { total, pending, approved, rejected };
}

export async function listApprovalTasks(filters: Record<string, string> = {}, entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  if (filters.status) query.status = filters.status;
  if (filters.type) query.type = filters.type;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([
    ApprovalTask.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ApprovalTask.countDocuments(query),
  ]);
  return { items, total, page, limit };
}

export async function getApprovalTaskById(taskId: string) {
  return ApprovalTask.findOne({ taskId }).lean();
}

export async function submitApprovalDecision(taskId: string, decision: string, approvedBy: string, reason?: string) {
  const status = decision === 'approve' ? 'approved' : 'rejected';
  return ApprovalTask.findOneAndUpdate({ taskId }, { status, approvedBy, decision, reason }, { new: true }).lean();
}

// ─── Finance Rules / Config ───────────────────────────────────────────────────

export async function getTaxRules(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return TaxRule.find(query).lean();
}

export async function createTaxRule(data: Record<string, unknown>, entityId?: string) {
  return TaxRule.create({ ...data, entityId });
}

export async function updateTaxRule(ruleId: string, updates: Record<string, unknown>) {
  return TaxRule.findByIdAndUpdate(ruleId, updates, { new: true }).lean();
}

export async function getPayoutSchedules(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return PayoutSchedule.find(query).lean();
}

export async function createPayoutSchedule(data: Record<string, unknown>, entityId?: string) {
  return PayoutSchedule.create({ ...data, entityId });
}

export async function updatePayoutSchedule(scheduleId: string, updates: Record<string, unknown>) {
  return PayoutSchedule.findByIdAndUpdate(scheduleId, updates, { new: true }).lean();
}

export async function getCommissionSlabs(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return CommissionSlab.find(query).lean();
}

export async function createCommissionSlab(data: Record<string, unknown>, entityId?: string) {
  return CommissionSlab.create({ ...data, entityId });
}

export async function updateCommissionSlab(slabId: string, updates: Record<string, unknown>) {
  return CommissionSlab.findByIdAndUpdate(slabId, updates, { new: true }).lean();
}

export async function getReconciliationRules(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return ReconciliationRule.find(query).lean();
}

export async function updateReconciliationRule(ruleId: string, updates: Record<string, unknown>) {
  return ReconciliationRule.findByIdAndUpdate(ruleId, updates, { new: true }).lean();
}

export async function getRefundPolicies(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return RefundPolicy.find(query).lean();
}

export async function updateRefundPolicy(policyId: string, updates: Record<string, unknown>) {
  return RefundPolicy.findByIdAndUpdate(policyId, updates, { new: true }).lean();
}

export async function getInvoiceSettings(entityId?: string) {
  return InvoiceSettingsConfig.findOne(entityId ? { entityId } : {}).lean();
}

export async function updateInvoiceSettings(entityId: string, updates: Record<string, unknown>) {
  return InvoiceSettingsConfig.findOneAndUpdate({ entityId }, { ...updates, entityId }, { new: true, upsert: true }).lean();
}

export async function getPaymentTerms(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return PaymentTerm.find(query).lean();
}

export async function updatePaymentTerm(termId: string, updates: Record<string, unknown>) {
  return PaymentTerm.findByIdAndUpdate(termId, updates, { new: true }).lean();
}

export async function getFinancialLimits(entityId?: string) {
  const query: any = {};
  if (entityId) query.entityId = entityId;
  return FinancialLimit.find(query).lean();
}

export async function updateFinancialLimit(limitId: string, updates: Record<string, unknown>) {
  return FinancialLimit.findByIdAndUpdate(limitId, updates, { new: true }).lean();
}

export async function getFinancialYear(entityId?: string) {
  return FinancialYearConfig.findOne(entityId ? { entityId } : { active: true }).lean();
}

export async function updateFinancialYear(entityId: string, updates: Record<string, unknown>) {
  return FinancialYearConfig.findOneAndUpdate({ entityId }, { ...updates, entityId }, { new: true, upsert: true }).lean();
}
