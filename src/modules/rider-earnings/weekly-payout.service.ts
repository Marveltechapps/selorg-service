import mongoose from 'mongoose';
import { PickerNotification, PickerTransaction, PickerUser, PickerWallet, PickerWithdrawalRequest } from '../picker/picker.models';
import { lastClosedWeekKey, weekBounds, cycleLabel } from '../admin/payout-runs.service';
import { emitToPicker } from '../../services/realtime.service';
import { logger } from '../../utils/logger';
import { isDuplicateKey } from './ledger';
import { describePayoutProvider, payoutAdapter, type PayoutTransferResult } from './payout-provider';
import { RiderWeeklyPayout, type IRiderWeeklyPayout, type WeeklyPayoutStatus } from './weekly-payout.model';
import { roundInr } from './tip.rules';

const PAYMENT_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,80}$/;
const CHUNK = 200;

interface WeekBucket { delivery: number; tips: number; other: number }

function rupee(n: number): string {
  return `₹${roundInr(n).toLocaleString('en-IN')}`;
}

async function notifyPayout(riderId: string, title: string, body: string, data: Record<string, unknown>): Promise<void> {
  try {
    await PickerNotification.create({
      userId: new mongoose.Types.ObjectId(riderId),
      type: 'earnings.payout',
      title,
      body,
      data,
      read: false,
    });
  } catch (err) {
    logger.warn('payout notification was not saved', { riderId, error: (err as Error).message });
  }
  emitToPicker(riderId, 'earnings:updated', { reason: 'payout', ...data });
}

async function weekBuckets(ids: mongoose.Types.ObjectId[], start: Date, end: Date): Promise<Map<string, WeekBucket>> {
  const rows = await PickerTransaction.aggregate<{ _id: mongoose.Types.ObjectId; delivery: number; tips: number; other: number }>([
    {
      $match: {
        userId: { $in: ids },
        type: 'credit',
        status: 'completed',
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: '$userId',
        delivery: {
          $sum: {
            $cond: [
              { $or: [
                { $eq: ['$category', 'delivery'] },
                { $regexMatch: { input: { $ifNull: ['$description', ''] }, regex: '^(Delivery|Bulk stop)' } },
              ] },
              '$amount',
              0,
            ],
          },
        },
        tips: { $sum: { $cond: [{ $or: [{ $eq: ['$category', 'tip'] }, { $regexMatch: { input: { $ifNull: ['$referenceId', ''] }, regex: '^tip:' } }] }, '$amount', 0] } },
        other: {
          $sum: {
            $cond: [
              { $or: [
                { $eq: ['$category', 'delivery'] },
                { $eq: ['$category', 'tip'] },
                { $regexMatch: { input: { $ifNull: ['$description', ''] }, regex: '^(Delivery|Bulk stop)' } },
                { $regexMatch: { input: { $ifNull: ['$referenceId', ''] }, regex: '^tip:' } },
              ] },
              0,
              '$amount',
            ],
          },
        },
      },
    },
  ]);
  return new Map(rows.map((row) => [String(row._id), {
    delivery: roundInr(row.delivery),
    tips: roundInr(row.tips),
    other: roundInr(row.other),
  }]));
}

async function releaseReserve(riderId: mongoose.Types.ObjectId, amount: number): Promise<void> {
  if (!(amount > 0)) return;
  await PickerWallet.updateOne(
    { userId: riderId, reservedBalance: { $gte: amount } },
    { $inc: { availableBalance: amount, reservedBalance: -amount } },
  );
}

async function debitReserved(payout: IRiderWeeklyPayout): Promise<void> {
  const debitRef = `payout:${payout._id}`;
  const existing = await PickerTransaction.findOne({
    userId: payout.riderId,
    type: 'debit',
    referenceId: debitRef,
  }).select('_id').lean();
  if (existing) {
    payout.withdrawalDebitRef = debitRef;
    return;
  }
  let created: { _id: unknown };
  try {
    created = await PickerTransaction.create({
      userId: payout.riderId,
      type: 'debit',
      amount: payout.payableAmount,
      description: `Weekly payout ${payout.weekKey}`,
      referenceId: debitRef,
      category: 'withdrawal',
      status: 'completed',
      currency: payout.currency || 'INR',
    });
  } catch (err) {
    if (isDuplicateKey(err)) {
      payout.withdrawalDebitRef = debitRef;
      return;
    }
    throw err;
  }
  const updated = await PickerWallet.updateOne(
    { userId: payout.riderId, reservedBalance: { $gte: payout.payableAmount } },
    { $inc: { reservedBalance: -payout.payableAmount } },
  );
  if (updated.modifiedCount === 0) {
    await PickerTransaction.deleteOne({ _id: created._id });
    throw Object.assign(new Error('Reserved balance was not available to pay out'), { statusCode: 409 });
  }
  payout.withdrawalDebitRef = debitRef;
}

export async function generateWeeklyRiderPayouts(now: Date = new Date()): Promise<{
  weekKey: string;
  created: number;
  skipped: number;
  provider: ReturnType<typeof describePayoutProvider>;
}> {
  const weekKey = lastClosedWeekKey(now);
  const { start, end } = weekBounds(weekKey);
  const provider = describePayoutProvider();
  const riders = await PickerUser.find({ workforceRole: 'rider', status: 'ACTIVE' }).select('_id name').lean() as Array<{ _id: mongoose.Types.ObjectId; name?: string }>;
  const names = new Map(riders.map((rider) => [String(rider._id), String(rider.name || '').trim()]));
  let created = 0;
  let skipped = 0;

  for (let i = 0; i < riders.length; i += CHUNK) {
    const chunk = riders.slice(i, i + CHUNK).map((rider) => rider._id);
    const [wallets, buckets] = await Promise.all([
      PickerWallet.find({ userId: { $in: chunk }, availableBalance: { $gte: 1 } }).select('userId availableBalance').lean() as Promise<Array<{ userId: mongoose.Types.ObjectId; availableBalance?: number }>>,
      weekBuckets(chunk, start, end),
    ]);

    for (const wallet of wallets) {
      const riderId = wallet.userId;
      const amount = roundInr(wallet.availableBalance || 0);
      if (amount < 1) {
        skipped += 1;
        continue;
      }
      const idempotencyKey = `weekly:${weekKey}:${riderId}`;
      if (await RiderWeeklyPayout.exists({ riderId, weekKey })) {
        skipped += 1;
        continue;
      }
      const reserved = await PickerWallet.findOneAndUpdate(
        { userId: riderId, availableBalance: { $gte: amount } },
        { $inc: { availableBalance: -amount, reservedBalance: amount } },
        { new: true },
      );
      if (!reserved) {
        skipped += 1;
        continue;
      }
      const bucket = buckets.get(String(riderId)) || { delivery: 0, tips: 0, other: 0 };
      let payout: IRiderWeeklyPayout;
      try {
        payout = await RiderWeeklyPayout.create({
          riderId,
          riderName: names.get(String(riderId)) || 'Rider',
          weekKey,
          periodStart: start,
          periodEnd: end,
          weekDelivery: bucket.delivery,
          weekTips: bucket.tips,
          weekOther: bucket.other,
          payableAmount: amount,
          status: 'pending',
          channel: provider.canTransfer ? 'provider' : 'admin',
          providerName: provider.name,
          idempotencyKey,
        });
      } catch (err) {
        await releaseReserve(riderId, amount);
        if (isDuplicateKey(err)) {
          skipped += 1;
          continue;
        }
        logger.error('weekly rider payout was not created', { riderId: String(riderId), weekKey, error: (err as Error).message });
        throw err;
      }
      created += 1;
      logger.info('weekly rider payout reserved', {
        payoutId: String(payout._id),
        riderId: String(riderId),
        weekKey,
        amount,
        channel: payout.channel,
      });
      try {
        if (provider.canTransfer) {
          await submitToProvider(payout, provider.name || 'provider');
        }
        await notifyPayout(
          String(riderId),
          'Weekly payout ready',
          provider.canTransfer
            ? `${rupee(amount)} for ${cycleLabel(payout.weekKey)} has been submitted for transfer.`
            : `${rupee(amount)} for ${cycleLabel(payout.weekKey)} is waiting for admin transfer. It is not paid yet.`,
          { payoutId: String(payout._id), weekKey, amount, status: payout.status },
        );
      } catch (err) {
        logger.error('weekly rider payout was reserved but follow-up failed', {
          payoutId: String(payout._id),
          riderId: String(riderId),
          weekKey,
          error: (err as Error).message,
        });
      }
    }
  }

  logger.info('weekly rider payout run finished', { weekKey, created, skipped, provider: provider.name, canTransfer: provider.canTransfer });
  return { weekKey, created, skipped, provider };
}

async function submitToProvider(payout: IRiderWeeklyPayout, providerName: string): Promise<void> {
  const adapter = payoutAdapter();
  if (!adapter) return;
  let result: PayoutTransferResult;
  try {
    result = await adapter({
      payoutId: String(payout._id),
      riderId: String(payout.riderId),
      amount: payout.payableAmount,
      currency: payout.currency || 'INR',
      weekKey: payout.weekKey,
      idempotencyKey: payout.idempotencyKey,
    });
  } catch (err) {
    payout.status = 'failed';
    payout.failureReason = (err as Error).message || 'Payout provider request failed';
    payout.processedAt = new Date();
    await payout.save();
    await releaseReserve(payout.riderId, payout.payableAmount);
    logger.error('payout provider request failed', { payoutId: String(payout._id), error: payout.failureReason });
    return;
  }
  if (result.status === 'failed') {
    payout.status = 'failed';
    payout.failureReason = result.failureReason || 'Payout provider rejected the transfer';
    payout.providerReference = result.providerReference || null;
    payout.processedAt = new Date();
    await payout.save();
    await releaseReserve(payout.riderId, payout.payableAmount);
    return;
  }
  payout.status = 'processing';
  payout.providerName = providerName;
  payout.providerReference = result.providerReference || null;
  payout.processedAt = new Date();
  await payout.save();
  logger.info('weekly payout submitted to provider', { payoutId: String(payout._id), providerReference: payout.providerReference });
}

async function loadOpenPayout(id: string, allowed: WeeklyPayoutStatus[]): Promise<IRiderWeeklyPayout> {
  if (!mongoose.isValidObjectId(id)) {
    throw Object.assign(new Error('Payout not found'), { statusCode: 404 });
  }
  const payout = await RiderWeeklyPayout.findById(id);
  if (!payout) throw Object.assign(new Error('Payout not found'), { statusCode: 404 });
  if (!allowed.includes(payout.status)) {
    throw Object.assign(new Error(`This payout is already ${payout.status}`), { statusCode: 409 });
  }
  return payout;
}

export async function processWeeklyPayout(id: string): Promise<IRiderWeeklyPayout> {
  const payout = await loadOpenPayout(id, ['pending']);
  const provider = describePayoutProvider();
  if (provider.canTransfer) {
    await submitToProvider(payout, provider.name || 'provider');
    return payout;
  }
  payout.status = 'processing';
  payout.channel = 'admin';
  payout.processedAt = new Date();
  await payout.save();
  await notifyPayout(
    String(payout.riderId),
    'Weekly payout processing',
    `${rupee(payout.payableAmount)} for ${cycleLabel(payout.weekKey)} is being transferred. It is not marked paid until the bank reference is recorded.`,
    { payoutId: String(payout._id), status: 'processing', amount: payout.payableAmount },
  );
  logger.info('weekly payout moved to processing', { payoutId: String(payout._id) });
  return payout;
}

export async function confirmWeeklyPayout(
  id: string,
  paymentReference: string,
  actorId: string,
  source: 'admin_utr' | 'provider' = 'admin_utr',
): Promise<IRiderWeeklyPayout> {
  const reference = String(paymentReference || '').trim();
  if (!PAYMENT_REFERENCE.test(reference)) {
    throw Object.assign(new Error('A bank or provider reference is required before a payout can be marked paid'), { statusCode: 400 });
  }
  const payout = await loadOpenPayout(id, ['pending', 'processing']);
  await debitReserved(payout);
  payout.status = 'paid';
  payout.paymentReference = reference;
  payout.confirmationSource = source;
  payout.confirmedAt = new Date();
  payout.confirmedBy = actorId || null;
  await payout.save();
  await notifyPayout(
    String(payout.riderId),
    'Weekly payout paid',
    `${rupee(payout.payableAmount)} for ${cycleLabel(payout.weekKey)} was transferred. Reference ${reference}.`,
    { payoutId: String(payout._id), status: 'paid', amount: payout.payableAmount, paymentReference: reference },
  );
  logger.info('weekly payout confirmed paid', { payoutId: String(payout._id), reference, source });
  return payout;
}

export async function rejectWeeklyPayout(id: string, reason: string): Promise<IRiderWeeklyPayout> {
  const note = String(reason || '').trim();
  if (note.length < 3) throw Object.assign(new Error('A rejection reason is required'), { statusCode: 400 });
  const payout = await loadOpenPayout(id, ['pending', 'processing']);
  await releaseReserve(payout.riderId, payout.payableAmount);
  payout.status = 'rejected';
  payout.failureReason = note;
  payout.processedAt = new Date();
  await payout.save();
  await notifyPayout(
    String(payout.riderId),
    'Weekly payout rejected',
    `${rupee(payout.payableAmount)} was returned to your available balance. ${note}`,
    { payoutId: String(payout._id), status: 'rejected', amount: payout.payableAmount },
  );
  logger.info('weekly payout rejected', { payoutId: String(payout._id) });
  return payout;
}

export async function failWeeklyPayout(id: string, reason: string): Promise<IRiderWeeklyPayout> {
  const note = String(reason || '').trim();
  if (note.length < 3) throw Object.assign(new Error('A failure reason is required'), { statusCode: 400 });
  const payout = await loadOpenPayout(id, ['pending', 'processing']);
  await releaseReserve(payout.riderId, payout.payableAmount);
  payout.status = 'failed';
  payout.failureReason = note;
  payout.processedAt = new Date();
  await payout.save();
  await notifyPayout(
    String(payout.riderId),
    'Weekly payout failed',
    `${rupee(payout.payableAmount)} could not be transferred and is back in your available balance. ${note}`,
    { payoutId: String(payout._id), status: 'failed', amount: payout.payableAmount },
  );
  logger.info('weekly payout failed', { payoutId: String(payout._id), reason: note });
  return payout;
}

export function toPayoutRow(payout: IRiderWeeklyPayout | Record<string, any>) {
  return {
    id: String(payout._id),
    riderId: String(payout.riderId),
    riderName: payout.riderName || 'Rider',
    weekKey: payout.weekKey,
    cycle: cycleLabel(String(payout.weekKey)),
    periodStart: payout.periodStart,
    periodEnd: payout.periodEnd,
    weekDelivery: roundInr(payout.weekDelivery || 0),
    weekTips: roundInr(payout.weekTips || 0),
    weekOther: roundInr(payout.weekOther || 0),
    payableAmount: roundInr(payout.payableAmount || 0),
    currency: payout.currency || 'INR',
    status: payout.status,
    channel: payout.channel,
    providerName: payout.providerName || null,
    providerReference: payout.providerReference || null,
    paymentReference: payout.paymentReference || null,
    confirmationSource: payout.confirmationSource || null,
    failureReason: payout.failureReason || null,
    createdAt: payout.createdAt,
    processedAt: payout.processedAt || null,
    confirmedAt: payout.confirmedAt || null,
  };
}

export async function listWeeklyPayouts(query: { status?: string; weekKey?: string; riderId?: string; page?: number; limit?: number }) {
  const page = Math.max(1, query.page || 1);
  const limit = Math.min(100, Math.max(1, query.limit || 20));
  const filter: Record<string, unknown> = {};
  if (query.status && query.status !== 'all') filter.status = query.status;
  if (query.weekKey) filter.weekKey = query.weekKey;
  if (query.riderId && mongoose.isValidObjectId(query.riderId)) filter.riderId = new mongoose.Types.ObjectId(query.riderId);
  const [rows, total] = await Promise.all([
    RiderWeeklyPayout.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    RiderWeeklyPayout.countDocuments(filter),
  ]);
  return { items: rows.map(toPayoutRow), total, page, limit };
}

export async function exportWeeklyPayouts(weekKey?: string): Promise<{ filename: string; csv: string; count: number }> {
  const key = weekKey || lastClosedWeekKey();
  const rows = await RiderWeeklyPayout.find({ weekKey: key }).sort({ riderName: 1 }).limit(5000).lean();
  const header = ['payoutId', 'riderId', 'riderName', 'week', 'delivery', 'tips', 'other', 'payable', 'status', 'channel', 'paymentReference', 'failureReason'];
  const lines = rows.map((row) => [
    String(row._id),
    String(row.riderId),
    csvCell(row.riderName),
    row.weekKey,
    row.weekDelivery,
    row.weekTips,
    row.weekOther,
    row.payableAmount,
    row.status,
    row.channel,
    csvCell(row.paymentReference || ''),
    csvCell(row.failureReason || ''),
  ].join(','));
  return {
    filename: `rider-payouts-${key}.csv`,
    csv: [header.join(','), ...lines].join('\n'),
    count: rows.length,
  };
}

function csvCell(value: string): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

export async function earningsOverview() {
  const provider = describePayoutProvider();
  const [wallets, tips, payouts, failedTxns] = await Promise.all([
    PickerWallet.aggregate<{ available: number; pending: number; reserved: number; tips: number; riders: number }>([
      { $group: {
        _id: null,
        available: { $sum: '$availableBalance' },
        pending: { $sum: '$pendingBalance' },
        reserved: { $sum: '$reservedBalance' },
        tips: { $sum: '$totalTips' },
        riders: { $sum: 1 },
      } },
    ]),
    PickerTransaction.aggregate<{ amount: number; count: number }>([
      { $match: { category: 'tip', type: 'credit', status: { $in: ['completed', 'pending'] } } },
      { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
    RiderWeeklyPayout.aggregate<{ _id: WeeklyPayoutStatus; count: number; amount: number }>([
      { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$payableAmount' } } },
    ]),
    PickerTransaction.countDocuments({ status: 'failed' }),
  ]);
  const wallet = wallets[0] || { available: 0, pending: 0, reserved: 0, tips: 0, riders: 0 };
  const tip = tips[0] || { amount: 0, count: 0 };
  return {
    provider,
    riders: wallet.riders,
    availableBalance: roundInr(wallet.available),
    pendingBalance: roundInr(wallet.pending),
    reservedBalance: roundInr(wallet.reserved),
    totalTips: roundInr(tip.amount || wallet.tips),
    tipCount: tip.count,
    failedTransactions: failedTxns,
    payouts: payouts.map((row) => ({ status: row._id, count: row.count, amount: roundInr(row.amount) })),
    lastClosedWeek: lastClosedWeekKey(),
  };
}

export async function listDeliveryTips(query: { page?: number; limit?: number }) {
  const page = Math.max(1, query.page || 1);
  const limit = Math.min(100, Math.max(1, query.limit || 20));
  const filter = { category: 'tip', type: 'credit' };
  const [rows, total] = await Promise.all([
    PickerTransaction.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    PickerTransaction.countDocuments(filter),
  ]);
  const riderIds = [...new Set(rows.map((row) => String(row.userId)))];
  const riders = riderIds.length
    ? await PickerUser.find({ _id: { $in: riderIds } }).select('name phone').lean() as Array<{ _id: unknown; name?: string; phone?: string }>
    : [];
  const names = new Map(riders.map((rider) => [String(rider._id), rider.name || 'Rider']));
  return {
    items: rows.map((row) => ({
      id: String(row._id),
      riderId: String(row.userId),
      riderName: names.get(String(row.userId)) || 'Rider',
      amount: roundInr(row.amount),
      status: row.status,
      description: row.description,
      orderId: row.orderId ? String(row.orderId) : null,
      referenceId: row.referenceId || null,
      createdAt: row.createdAt,
    })),
    total,
    page,
    limit,
  };
}

export async function listFailedEarnings() {
  const [transactions, payouts] = await Promise.all([
    PickerTransaction.find({ status: 'failed' }).sort({ createdAt: -1 }).limit(100).lean(),
    RiderWeeklyPayout.find({ status: 'failed' }).sort({ updatedAt: -1 }).limit(100).lean(),
  ]);
  return {
    transactions: transactions.map((row) => ({
      id: String(row._id),
      riderId: String(row.userId),
      type: row.type,
      category: (row as { category?: string }).category || null,
      amount: roundInr(row.amount),
      description: row.description,
      referenceId: row.referenceId || null,
      createdAt: row.createdAt,
    })),
    payouts: payouts.map(toPayoutRow),
  };
}

export async function riderLedger(riderId: string) {
  if (!mongoose.isValidObjectId(riderId)) throw Object.assign(new Error('Rider not found'), { statusCode: 404 });
  const userId = new mongoose.Types.ObjectId(riderId);
  const rider = await PickerUser.findById(userId).select('name phone status workforceRole').lean();
  if (!rider) throw Object.assign(new Error('Rider not found'), { statusCode: 404 });
  const [wallet, transactions, withdrawals, payouts] = await Promise.all([
    PickerWallet.findOne({ userId }).lean(),
    PickerTransaction.find({ userId }).sort({ createdAt: -1 }).limit(100).lean(),
    PickerWithdrawalRequest.find({ userId }).sort({ createdAt: -1 }).limit(50).lean(),
    RiderWeeklyPayout.find({ riderId: userId }).sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  return {
    rider: { id: riderId, name: (rider as { name?: string }).name || 'Rider', phone: (rider as { phone?: string }).phone || '', status: (rider as { status?: string }).status },
    wallet: {
      availableBalance: roundInr((wallet as { availableBalance?: number } | null)?.availableBalance || 0),
      pendingBalance: roundInr((wallet as { pendingBalance?: number } | null)?.pendingBalance || 0),
      reservedBalance: roundInr((wallet as { reservedBalance?: number } | null)?.reservedBalance || 0),
      totalEarnings: roundInr((wallet as { totalEarnings?: number } | null)?.totalEarnings || 0),
      totalTips: roundInr((wallet as { totalTips?: number } | null)?.totalTips || 0),
      totalDeliveryEarnings: roundInr((wallet as { totalDeliveryEarnings?: number } | null)?.totalDeliveryEarnings || 0),
    },
    transactions: transactions.map((row) => ({
      id: String(row._id),
      type: row.type,
      category: (row as { category?: string }).category || null,
      amount: roundInr(row.amount),
      status: row.status,
      description: row.description,
      referenceId: row.referenceId || null,
      createdAt: row.createdAt,
    })),
    withdrawals,
    payouts: payouts.map(toPayoutRow),
  };
}
