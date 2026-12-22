/**
 * Sodakku profit share service.
 *
 * The share is derived from data the order flow already writes (order status, delivered
 * items, completed refunds); no Selorg order, cancellation or refund code is changed.
 * `syncOrderProfitShare` is idempotent: it is run by the background sync, when a
 * customer or admin reads shares, and from the admin "Sync now" action.
 *
 * State machine of a record:
 *   (delivered order)            -> earned
 *   earned  + cancel/full refund -> reversed
 *   earned  + partial refund     -> earned (smaller amount)
 *   earned  + admin marks paid   -> paid
 *   paid    + later refund       -> recovery_due (paid more than now owed; admin follows up)
 */
import mongoose, { Types } from 'mongoose';
import { getBrand } from '../../config/brand';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { Order } from '../orders/order.model';
import { RefundRequest } from '../orders/refund-request.model';
import { Product } from '../products/products.model';
import {
  assertValidPercent,
  computeProfitShare,
  roundMoney,
  type ProfitShareLineInput,
  type ProfitShareResult,
} from './profit-share.calc';
import {
  ProfitShare,
  ProfitSharePayoutAccount,
  ProfitShareSettings,
  PROFIT_SHARE_SETTINGS_ID,
  type IProfitShare,
  type IProfitShareSettings,
  type ProfitShareStatus,
} from './profit-share.model';

export const COUNTED_REFUND_STATUSES = ['processed', 'completed'] as const;
const SYSTEM_ACTOR = 'system';

export function isProfitShareEnabledForBrand(): boolean {
  return getBrand().features.profitShare === true;
}

function assertBrand(): void {
  if (!isProfitShareEnabledForBrand()) throw AppError.notFound('Profit share');
}

// ─── Settings ───────────────────────────────────────────────────────────────

export interface ProfitShareSettingsView {
  enabled: boolean;
  percent: number;
  minPercent: number;
  maxPercent: number;
  updatedBy: string;
  updatedAt: string | null;
}

export async function getSettings(): Promise<IProfitShareSettings> {
  assertBrand();
  const existing = await ProfitShareSettings.findById(PROFIT_SHARE_SETTINGS_ID).lean<IProfitShareSettings>();
  if (existing) return existing;
  const created = await ProfitShareSettings.findOneAndUpdate(
    { _id: PROFIT_SHARE_SETTINGS_ID },
    { $setOnInsert: { _id: PROFIT_SHARE_SETTINGS_ID } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean<IProfitShareSettings>();
  return created as IProfitShareSettings;
}

export function toSettingsView(s: IProfitShareSettings): ProfitShareSettingsView {
  return {
    enabled: s.enabled !== false,
    percent: s.percent,
    minPercent: 5,
    maxPercent: 10,
    updatedBy: s.updatedBy || '',
    updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : null,
  };
}

export async function updateSettings(
  input: { percent?: unknown; enabled?: unknown },
  actor: string,
): Promise<IProfitShareSettings> {
  assertBrand();
  const current = await getSettings();
  let percent = current.percent;
  if (input.percent !== undefined) {
    try {
      percent = assertValidPercent(input.percent);
    } catch (err) {
      throw AppError.badRequest((err as Error).message);
    }
  }
  const enabled = input.enabled === undefined ? current.enabled !== false : input.enabled === true;
  const at = new Date();
  const updated = await ProfitShareSettings.findOneAndUpdate(
    { _id: PROFIT_SHARE_SETTINGS_ID },
    {
      $set: { percent, enabled, updatedBy: actor, updatedAt: at },
      $push: { history: { $each: [{ percent, enabled, by: actor, at }], $slice: -50 } },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean<IProfitShareSettings>();
  return updated as IProfitShareSettings;
}

// ─── Calculation inputs ─────────────────────────────────────────────────────

interface OrderForShare {
  _id: Types.ObjectId;
  orderNumber?: string;
  userId: Types.ObjectId;
  status: string;
  items?: Array<Record<string, unknown>>;
  itemTotal?: number;
  deliveredAt?: Date | null;
}

function toLines(items: Array<Record<string, unknown>> = []): ProfitShareLineInput[] {
  return items.map((it) => ({
    productId: String(it.productId ?? ''),
    productName: String(it.productName ?? ''),
    quantity: Number(it.quantity) || 0,
    price: Number(it.price) || 0,
    taxAmount: Number(it.taxAmount) || 0,
    itemStatus: typeof it.itemStatus === 'string' ? it.itemStatus : undefined,
  }));
}

async function loadProductFacts(productIds: string[]): Promise<Record<string, { cost: number; gstRate: number }>> {
  const ids = [...new Set(productIds)].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) return {};
  const rows = await Product.find({ _id: { $in: ids } }, { costPrice: 1, gstRate: 1 }).lean<
    Array<{ _id: Types.ObjectId; costPrice?: number; gstRate?: number }>
  >();
  const out: Record<string, { cost: number; gstRate: number }> = {};
  for (const r of rows) out[String(r._id)] = { cost: Number(r.costPrice) || 0, gstRate: Number(r.gstRate) || 0 };
  return out;
}

export async function loadCostByProduct(productIds: string[]): Promise<Record<string, number>> {
  const facts = await loadProductFacts(productIds);
  return Object.fromEntries(Object.entries(facts).map(([id, f]) => [id, f.cost]));
}

export async function refundedAmountForOrder(orderId: Types.ObjectId | string): Promise<number> {
  const id = String(orderId);
  const ids: unknown[] = [id];
  if (mongoose.isValidObjectId(id)) ids.push(new Types.ObjectId(id));
  const refunds = await RefundRequest.find(
    { orderId: { $in: ids }, status: { $in: COUNTED_REFUND_STATUSES as unknown as string[] } },
    { amount: 1 },
  ).lean<Array<{ amount?: number }>>();
  return roundMoney(refunds.reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
}

/**
 * Estimate for a cart / checkout (nothing is stored). Cost and GST rate come from the
 * catalogue, as at order creation, never from the client.
 */
export async function estimateForItems(
  items: Array<{ productId: string; quantity: number; price: number }>,
): Promise<ProfitShareResult & { enabled: boolean }> {
  assertBrand();
  const settings = await getSettings();
  const facts = await loadProductFacts(items.map((i) => String(i.productId)));
  const costByProduct = Object.fromEntries(Object.entries(facts).map(([id, f]) => [id, f.cost]));
  const lines: ProfitShareLineInput[] = items.map((i) => {
    const quantity = Number(i.quantity) || 0;
    const price = Number(i.price) || 0;
    const gstRate = facts[String(i.productId)]?.gstRate || 0;
    const lineTotal = price * quantity;
    const taxAmount = lineTotal * (gstRate / (100 + gstRate));
    return { productId: String(i.productId), quantity, price, taxAmount };
  });
  const result = computeProfitShare({ lines, costByProduct, percent: settings.percent });
  return { ...result, enabled: settings.enabled !== false, lines: result.lines };
}

// ─── Sync one order ─────────────────────────────────────────────────────────

export type SyncOutcome = 'created' | 'updated' | 'reversed' | 'recovery_due' | 'unchanged' | 'skipped';

function event(type: IProfitShare['events'][number]['type'], amount: number, note: string, by = SYSTEM_ACTOR) {
  return { type, amount: roundMoney(amount), note, by, at: new Date() };
}

export async function syncOrderProfitShare(orderId: string | Types.ObjectId): Promise<SyncOutcome> {
  if (!isProfitShareEnabledForBrand()) return 'skipped';
  const order = await Order.findById(orderId, {
    orderNumber: 1,
    userId: 1,
    status: 1,
    items: 1,
    itemTotal: 1,
    deliveredAt: 1,
  }).lean<OrderForShare>();
  if (!order) return 'skipped';

  const existing = await ProfitShare.findOne({ orderId: order._id });
  const cancelled = order.status === 'cancelled';

  if (!existing) {
    if (order.status !== 'delivered') return 'skipped';
    const settings = await getSettings();
    if (settings.enabled === false) return 'skipped';
    const lines = toLines(order.items);
    const [costByProduct, refundedAmount] = await Promise.all([
      loadCostByProduct(lines.map((l) => l.productId)),
      refundedAmountForOrder(order._id),
    ]);
    const r = computeProfitShare({
      lines,
      costByProduct,
      percent: settings.percent,
      refundedAmount,
      orderItemTotal: Number(order.itemTotal) || undefined,
    });
    const status: ProfitShareStatus = r.share > 0 ? 'earned' : 'reversed';
    try {
      await ProfitShare.create({
        orderId: order._id,
        orderNumber: order.orderNumber || '',
        userId: order.userId,
        status,
        percent: r.percent,
        netItemTotal: r.netItemTotal,
        profit: r.profit,
        grossShare: r.grossShare,
        refundedAmount: r.refundedAmount,
        shareAmount: r.share,
        missingCostLines: r.missingCostLines,
        lines: r.lines,
        orderDeliveredAt: order.deliveredAt || null,
        earnedAt: new Date(),
        reversedAt: status === 'reversed' ? new Date() : null,
        reversalReason: status === 'reversed' ? (r.refundedAmount > 0 ? 'Refunded before the share was recorded' : 'No eligible profit on this order') : '',
        events: [event(status === 'earned' ? 'earned' : 'reversed', r.share, `Order delivered; ${r.percent}% of profit ₹${r.profit}`)],
      });
    } catch (err) {
      // Another process created it first (unique orderId): fine, it is idempotent.
      if ((err as { code?: number }).code === 11000) return 'unchanged';
      throw err;
    }
    return 'created';
  }

  if (existing.status === 'reversed') return 'unchanged';

  // Percent is locked when the share is earned; only refunds / cancellation change it later.
  const refundedAmount = await refundedAmountForOrder(order._id);
  let owed: number;
  if (cancelled) {
    owed = 0;
  } else if (refundedAmount !== existing.refundedAmount) {
    const measured = Number(order.itemTotal) || 0;
    const keptRatio = measured > 0 ? Math.max(0, 1 - refundedAmount / measured) : 0;
    owed = refundedAmount > 0 ? roundMoney(existing.grossShare * keptRatio) : existing.grossShare;
  } else {
    return 'unchanged';
  }

  const reason = cancelled ? 'Order cancelled' : `Refunds of ₹${refundedAmount} on this order`;
  existing.refundedAmount = refundedAmount;

  if (existing.status === 'earned') {
    if (owed <= 0) {
      existing.status = 'reversed';
      existing.shareAmount = 0;
      existing.reversedAt = new Date();
      existing.reversalReason = reason;
      existing.events.push(event('reversed', 0, reason));
      await existing.save();
      return 'reversed';
    }
    existing.shareAmount = owed;
    existing.events.push(event('recalculated', owed, reason));
    await existing.save();
    return 'updated';
  }

  // paid or recovery_due: money already left; record what is now owed.
  existing.shareAmount = owed;
  if (owed < existing.paidAmount) {
    existing.status = 'recovery_due';
    existing.events.push(event('recovery_due', roundMoney(existing.paidAmount - owed), `${reason}; ₹${roundMoney(existing.paidAmount - owed)} was over-paid`));
    await existing.save();
    return 'recovery_due';
  }
  existing.events.push(event('recalculated', owed, reason));
  await existing.save();
  return 'updated';
}

/**
 * Background sync: delivered orders without a share yet, and open shares whose order
 * was later cancelled or refunded. Bounded batch per run.
 */
export async function syncRecentProfitShares(opts: { lookbackDays?: number; limit?: number } = {}): Promise<Record<SyncOutcome, number>> {
  const counts: Record<SyncOutcome, number> = { created: 0, updated: 0, reversed: 0, recovery_due: 0, unchanged: 0, skipped: 0 };
  if (!isProfitShareEnabledForBrand()) return counts;
  const lookbackDays = opts.lookbackDays ?? 60;
  const limit = opts.limit ?? 500;
  const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

  const delivered = await Order.find({ status: 'delivered', updatedAt: { $gte: since } }, { _id: 1 })
    .sort({ updatedAt: -1 })
    .limit(limit * 4)
    .lean<Array<{ _id: Types.ObjectId }>>();
  const have = new Set(
    (await ProfitShare.find({ orderId: { $in: delivered.map((o) => o._id) } }, { orderId: 1 }).lean<Array<{ orderId: Types.ObjectId }>>()).map((s) =>
      String(s.orderId),
    ),
  );
  const missing = delivered.filter((o) => !have.has(String(o._id))).slice(0, limit);

  const open = await ProfitShare.find({ status: { $in: ['earned', 'paid', 'recovery_due'] }, updatedAt: { $gte: since } }, { orderId: 1 })
    .limit(limit)
    .lean<Array<{ orderId: Types.ObjectId }>>();

  for (const id of [...missing.map((o) => o._id), ...open.map((s) => s.orderId)]) {
    try {
      counts[await syncOrderProfitShare(id)] += 1;
    } catch (err) {
      logger.warn('[profit-share] sync failed for order', { orderId: String(id), error: (err as Error).message });
    }
  }
  return counts;
}

// ─── Customer views ─────────────────────────────────────────────────────────

export interface CustomerShareView {
  id: string;
  orderId: string;
  orderNumber: string;
  status: ProfitShareStatus;
  percent: number;
  profit: number;
  amount: number;
  paidAmount: number;
  earnedAt: string | null;
  paidAt: string | null;
  paymentReference: string;
}

export function toCustomerView(s: Pick<IProfitShare, 'orderId' | 'orderNumber' | 'status' | 'percent' | 'profit' | 'shareAmount' | 'paidAmount' | 'earnedAt' | 'paidAt' | 'paymentReference'> & { _id: unknown }): CustomerShareView {
  return {
    id: String(s._id),
    orderId: String(s.orderId),
    orderNumber: s.orderNumber || '',
    // A customer never sees "recovery_due": to them it is a paid share.
    status: s.status === 'recovery_due' ? 'paid' : s.status,
    percent: s.percent,
    profit: s.profit,
    amount: s.shareAmount,
    paidAmount: s.paidAmount || 0,
    earnedAt: s.earnedAt ? new Date(s.earnedAt).toISOString() : null,
    paidAt: s.paidAt ? new Date(s.paidAt).toISOString() : null,
    paymentReference: s.status === 'paid' || s.status === 'recovery_due' ? s.paymentReference || '' : '',
  };
}

export async function customerSummary(userId: string) {
  assertBrand();
  const settings = await getSettings();
  const uid = new Types.ObjectId(userId);
  const rows = await ProfitShare.aggregate<{ _id: string; amount: number; paid: number; count: number }>([
    { $match: { userId: uid } },
    { $group: { _id: '$status', amount: { $sum: '$shareAmount' }, paid: { $sum: '$paidAmount' }, count: { $sum: 1 } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  const account = await ProfitSharePayoutAccount.findOne({ userId: uid }).lean();
  return {
    enabled: settings.enabled !== false,
    percent: settings.percent,
    pendingAmount: roundMoney(by.earned?.amount || 0),
    paidAmount: roundMoney((by.paid?.paid || 0) + (by.recovery_due?.paid || 0)),
    ordersEarned: (by.earned?.count || 0) + (by.paid?.count || 0) + (by.recovery_due?.count || 0),
    hasPayoutAccount: Boolean(account),
  };
}

export async function customerShares(userId: string, page = 1, limit = 20) {
  assertBrand();
  const uid = new Types.ObjectId(userId);
  const [items, total] = await Promise.all([
    ProfitShare.find({ userId: uid }).sort({ earnedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ProfitShare.countDocuments({ userId: uid }),
  ]);
  return { items: items.map((s) => toCustomerView(s as never)), total };
}

export async function customerShareForOrder(userId: string, orderId: string) {
  assertBrand();
  if (!mongoose.isValidObjectId(orderId)) throw AppError.badRequest('Invalid order id');
  const order = await Order.findOne({ _id: orderId, userId: new Types.ObjectId(userId) }, { _id: 1, status: 1 }).lean<{ _id: Types.ObjectId; status: string }>();
  if (!order) throw AppError.notFound('Order', orderId);
  await syncOrderProfitShare(order._id);
  const share = await ProfitShare.findOne({ orderId: order._id }).lean();
  return { orderStatus: order.status, share: share ? toCustomerView(share as never) : null };
}

// ─── Payout account ─────────────────────────────────────────────────────────

const UPI_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_RE = /^\d{9,18}$/;

export function maskAccount(value: string): string {
  const v = String(value || '');
  return v.length <= 4 ? v : `${'•'.repeat(Math.min(8, v.length - 4))}${v.slice(-4)}`;
}

export function maskUpi(value: string): string {
  const [name, host] = String(value || '').split('@');
  if (!host) return '';
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${host}`;
}

type AccountLike = { method: 'upi' | 'bank'; accountHolderName?: string; upiId?: string; accountNumber?: string; ifsc?: string; bankName?: string; updatedAt?: Date };

export function toAccountView(a: AccountLike | null) {
  if (!a) return null;
  return {
    method: a.method,
    accountHolderName: a.accountHolderName || '',
    upiId: a.method === 'upi' ? maskUpi(a.upiId || '') : '',
    accountNumber: a.method === 'bank' ? maskAccount(a.accountNumber || '') : '',
    ifsc: a.method === 'bank' ? a.ifsc || '' : '',
    bankName: a.method === 'bank' ? a.bankName || '' : '',
    updatedAt: a.updatedAt ? new Date(a.updatedAt).toISOString() : null,
  };
}

export function describeDestination(a: AccountLike | null): string {
  if (!a) return '';
  return a.method === 'upi' ? `UPI ${maskUpi(a.upiId || '')}` : `${a.bankName || 'Bank'} ${maskAccount(a.accountNumber || '')} (${a.ifsc || ''})`;
}

export function validatePayoutAccount(input: Record<string, unknown>): AccountLike {
  const method = input.method === 'upi' ? 'upi' : input.method === 'bank' ? 'bank' : null;
  if (!method) throw AppError.badRequest('method must be "upi" or "bank"');
  const accountHolderName = String(input.accountHolderName || '').trim().slice(0, 120);
  if (accountHolderName.length < 2) throw AppError.badRequest('Account holder name is required');
  if (method === 'upi') {
    const upiId = String(input.upiId || '').trim();
    if (!UPI_RE.test(upiId)) throw AppError.badRequest('Enter a valid UPI ID (name@bank)');
    return { method, accountHolderName, upiId };
  }
  const accountNumber = String(input.accountNumber || '').replace(/\s+/g, '');
  const ifsc = String(input.ifsc || '').trim().toUpperCase();
  if (!ACCOUNT_RE.test(accountNumber)) throw AppError.badRequest('Account number must be 9 to 18 digits');
  if (!IFSC_RE.test(ifsc)) throw AppError.badRequest('Enter a valid IFSC code');
  const bankName = String(input.bankName || '').trim().slice(0, 120);
  return { method, accountHolderName, accountNumber, ifsc, bankName };
}

export async function getPayoutAccount(userId: string) {
  assertBrand();
  const a = await ProfitSharePayoutAccount.findOne({ userId: new Types.ObjectId(userId) }).lean<AccountLike>();
  return toAccountView(a);
}

export async function savePayoutAccount(userId: string, input: Record<string, unknown>) {
  assertBrand();
  const v = validatePayoutAccount(input);
  const doc = await ProfitSharePayoutAccount.findOneAndUpdate(
    { userId: new Types.ObjectId(userId) },
    {
      $set: {
        method: v.method,
        accountHolderName: v.accountHolderName,
        upiId: v.method === 'upi' ? v.upiId : '',
        accountNumber: v.method === 'bank' ? v.accountNumber : '',
        ifsc: v.method === 'bank' ? v.ifsc : '',
        bankName: v.method === 'bank' ? v.bankName : '',
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean<AccountLike>();
  return toAccountView(doc);
}

// ─── Admin ──────────────────────────────────────────────────────────────────

export async function adminSummary() {
  assertBrand();
  const rows = await ProfitShare.aggregate<{ _id: string; amount: number; paid: number; count: number }>([
    { $group: { _id: '$status', amount: { $sum: '$shareAmount' }, paid: { $sum: '$paidAmount' }, count: { $sum: 1 } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  const missingCost = await ProfitShare.countDocuments({ missingCostLines: { $gt: 0 } });
  const recoveryDue = by.recovery_due ? roundMoney(by.recovery_due.paid - by.recovery_due.amount) : 0;
  return {
    payableAmount: roundMoney(by.earned?.amount || 0),
    payableCount: by.earned?.count || 0,
    paidAmount: roundMoney((by.paid?.paid || 0) + (by.recovery_due?.paid || 0)),
    paidCount: (by.paid?.count || 0) + (by.recovery_due?.count || 0),
    reversedCount: by.reversed?.count || 0,
    recoveryDueAmount: recoveryDue,
    recoveryDueCount: by.recovery_due?.count || 0,
    ordersWithMissingCost: missingCost,
  };
}

export async function adminListShares(query: { status?: string; search?: string; page?: number; limit?: number }) {
  assertBrand();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const filter: Record<string, unknown> = {};
  if (query.status && (['earned', 'paid', 'reversed', 'recovery_due'] as string[]).includes(query.status)) filter.status = query.status;
  if (query.search) filter.orderNumber = { $regex: String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const [items, total] = await Promise.all([
    ProfitShare.find(filter).sort({ earnedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ProfitShare.countDocuments(filter),
  ]);
  const accounts = await ProfitSharePayoutAccount.find({ userId: { $in: items.map((i) => i.userId) } }).lean<Array<AccountLike & { userId: Types.ObjectId }>>();
  const accountByUser = new Map(accounts.map((a) => [String(a.userId), a]));
  return {
    items: items.map((s) => {
      const account = accountByUser.get(String(s.userId)) || null;
      return {
        id: String(s._id),
        orderId: String(s.orderId),
        orderNumber: s.orderNumber,
        userId: String(s.userId),
        status: s.status,
        percent: s.percent,
        netItemTotal: s.netItemTotal,
        profit: s.profit,
        grossShare: s.grossShare,
        refundedAmount: s.refundedAmount,
        shareAmount: s.shareAmount,
        paidAmount: s.paidAmount,
        missingCostLines: s.missingCostLines,
        earnedAt: s.earnedAt,
        paidAt: s.paidAt,
        paidBy: s.paidBy,
        paymentReference: s.paymentReference,
        payoutDestination: s.payoutDestination || describeDestination(account),
        // Admins need the full details to make the transfer.
        payoutAccount: account
          ? {
              method: account.method,
              accountHolderName: account.accountHolderName || '',
              upiId: account.upiId || '',
              accountNumber: account.accountNumber || '',
              ifsc: account.ifsc || '',
              bankName: account.bankName || '',
            }
          : null,
        reversalReason: s.reversalReason,
        lines: s.lines,
        events: s.events,
      };
    }),
    total,
    page,
    limit,
  };
}

export async function markSharesPaid(ids: string[], paymentReference: string, actor: string) {
  assertBrand();
  const reference = String(paymentReference || '').trim().slice(0, 120);
  if (!reference) throw AppError.badRequest('Payment reference (bank / UPI transaction id) is required');
  const valid = [...new Set(ids)].filter((id) => mongoose.isValidObjectId(id));
  if (!valid.length) throw AppError.badRequest('No valid share ids');

  const results: Array<{ id: string; ok: boolean; reason?: string }> = [];
  for (const id of valid) {
    // Bring the share up to date first, so a just-cancelled / refunded order is not paid.
    const before = await ProfitShare.findById(id, { orderId: 1, userId: 1 }).lean<{ orderId: Types.ObjectId; userId: Types.ObjectId }>();
    if (!before) {
      results.push({ id, ok: false, reason: 'not_found' });
      continue;
    }
    await syncOrderProfitShare(before.orderId);
    const account = await ProfitSharePayoutAccount.findOne({ userId: before.userId }).lean<AccountLike>();
    if (!account) {
      results.push({ id, ok: false, reason: 'no_payout_account' });
      continue;
    }
    const at = new Date();
    const updated = await ProfitShare.findOneAndUpdate(
      { _id: id, status: 'earned', shareAmount: { $gt: 0 } },
      [
        {
          $set: {
            status: 'paid',
            paidAmount: '$shareAmount',
            paidAt: at,
            paidBy: actor,
            paymentReference: reference,
            payoutDestination: describeDestination(account),
            events: {
              $concatArrays: ['$events', [{ type: 'paid', amount: '$shareAmount', note: `Paid, reference ${reference}`, by: actor, at }]],
            },
          },
        },
      ],
      { new: true },
    );
    results.push(updated ? { id, ok: true } : { id, ok: false, reason: 'not_payable' });
  }
  return { results, paid: results.filter((r) => r.ok).length };
}
