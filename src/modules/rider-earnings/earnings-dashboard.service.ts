import mongoose from 'mongoose';
import { PickerTransaction, PickerWallet, PickerWithdrawalRequest } from '../picker/picker.models';
import { hubDayStart } from '../picker/picker.format';
import { RiderWeeklyPayout } from './weekly-payout.model';
import { toPayoutRow } from './weekly-payout.service';
import { roundInr } from './tip.rules';

const DAY_MS = 86400000;
const HUB_OFFSET_MS = 330 * 60000;

function currentWeekStart(now = new Date()): Date {
  const hub = new Date(now.getTime() + HUB_OFFSET_MS);
  const dow = (hub.getUTCDay() + 6) % 7;
  const monday = Date.UTC(hub.getUTCFullYear(), hub.getUTCMonth(), hub.getUTCDate()) - dow * DAY_MS;
  return new Date(monday - HUB_OFFSET_MS);
}

type Bucket = 'tip' | 'delivery' | 'other' | 'clawback' | 'withdrawal';

interface LedgerRow {
  type?: string;
  category?: string;
  description?: string;
  referenceId?: string;
  amount?: number;
  status?: string;
  createdAt?: Date | string;
  _id?: unknown;
}

function bucketOf(row: LedgerRow): Bucket {
  const ref = String(row.referenceId || '');
  const category = String(row.category || '');
  if (category === 'clawback' || ref.startsWith('clawback:')) return 'clawback';
  if (row.type === 'debit' || category === 'withdrawal' || ref.startsWith('withdrawal:') || ref.startsWith('payout:')) return 'withdrawal';
  if (category === 'tip' || ref.startsWith('tip:')) return 'tip';
  if (category === 'delivery' || /^(Delivery|Bulk stop)\b/i.test(String(row.description || ''))) return 'delivery';
  return 'other';
}

interface WindowSums { delivery: number; tips: number; other: number }

function signedAmount(name: 'delivery' | 'tips' | 'other') {
  return {
    $switch: {
      branches: [
        { case: { $eq: ['$effective', name] }, then: '$amount' },
        { case: { $eq: ['$effective', `${name}-neg`] }, then: { $multiply: ['$amount', -1] } },
      ],
      default: 0,
    },
  };
}

function windowed(start: Date, name: 'delivery' | 'tips' | 'other') {
  return { $sum: { $cond: [{ $gte: ['$createdAt', start] }, signedAmount(name), 0] } };
}

/** Full ledger totals. A recent-row scan would under-count riders with long histories. */
async function sumEarnings(userId: mongoose.Types.ObjectId, todayStart: Date, weekStart: Date): Promise<{
  today: WindowSums; week: WindowSums; all: WindowSums;
}> {
  const empty = { delivery: 0, tips: 0, other: 0 };
  const [row] = await PickerTransaction.aggregate<Record<string, number>>([
    { $match: { userId, status: { $ne: 'failed' } } },
    {
      $addFields: {
        ref: { $ifNull: ['$referenceId', ''] },
        desc: { $ifNull: ['$description', ''] },
        cat: { $ifNull: ['$category', ''] },
      },
    },
    {
      $addFields: {
        effective: {
          $switch: {
            branches: [
              {
                case: { $or: [{ $eq: ['$cat', 'clawback'] }, { $regexMatch: { input: '$ref', regex: '^clawback:' } }] },
                then: {
                  $switch: {
                    branches: [
                      { case: { $regexMatch: { input: '$ref', regex: '^clawback:tip:' } }, then: 'tips-neg' },
                      { case: { $regexMatch: { input: '$ref', regex: '^clawback:' } }, then: 'delivery-neg' },
                    ],
                    default: 'other-neg',
                  },
                },
              },
              {
                case: { $or: [
                  { $eq: ['$type', 'debit'] },
                  { $eq: ['$cat', 'withdrawal'] },
                  { $regexMatch: { input: '$ref', regex: '^(withdrawal:|payout:)' } },
                ] },
                then: 'skip',
              },
              { case: { $and: [{ $eq: ['$status', 'pending'] }, { $eq: ['$type', 'credit'] }] }, then: 'skip' },
              { case: { $or: [{ $eq: ['$cat', 'tip'] }, { $regexMatch: { input: '$ref', regex: '^tip:' } }] }, then: 'tips' },
              {
                case: { $or: [
                  { $eq: ['$cat', 'delivery'] },
                  { $regexMatch: { input: '$desc', regex: '^(Delivery|Bulk stop)', options: 'i' } },
                ] },
                then: 'delivery',
              },
            ],
            default: 'other',
          },
        },
      },
    },
    {
      $group: {
        _id: null,
        allDelivery: { $sum: signedAmount('delivery') },
        allTips: { $sum: signedAmount('tips') },
        allOther: { $sum: signedAmount('other') },
        todayDelivery: windowed(todayStart, 'delivery'),
        todayTips: windowed(todayStart, 'tips'),
        todayOther: windowed(todayStart, 'other'),
        weekDelivery: windowed(weekStart, 'delivery'),
        weekTips: windowed(weekStart, 'tips'),
        weekOther: windowed(weekStart, 'other'),
      },
    },
  ]);
  const sums = row || {};
  const pick = (delivery: number, tips: number, other: number): WindowSums => ({
    delivery: roundInr(delivery || 0),
    tips: roundInr(tips || 0),
    other: roundInr(other || 0),
  });
  return {
    today: pick(sums.todayDelivery, sums.todayTips, sums.todayOther),
    week: pick(sums.weekDelivery, sums.weekTips, sums.weekOther),
    all: pick(sums.allDelivery, sums.allTips, sums.allOther),
  };
}

export async function getRiderEarningsDashboard(pickerId: string) {
  if (!mongoose.isValidObjectId(pickerId)) {
    throw Object.assign(new Error('Rider not found'), { statusCode: 404 });
  }
  const userId = new mongoose.Types.ObjectId(pickerId);
  const now = new Date();
  const todayStart = hubDayStart(now);
  const weekStart = currentWeekStart(now);
  const [wallet, transactions, withdrawals, payouts, sums] = await Promise.all([
    PickerWallet.findOne({ userId }).lean(),
    PickerTransaction.find({ userId }).sort({ createdAt: -1 }).limit(50).lean(),
    PickerWithdrawalRequest.find({ userId }).sort({ createdAt: -1 }).limit(20).lean(),
    RiderWeeklyPayout.find({ riderId: userId }).sort({ createdAt: -1 }).limit(20).lean(),
    sumEarnings(userId, todayStart, weekStart),
  ]);
  const { today, week, all } = sums;

  const available = roundInr((wallet as { availableBalance?: number } | null)?.availableBalance || 0);
  const pending = roundInr((wallet as { pendingBalance?: number } | null)?.pendingBalance || 0);
  const reserved = roundInr((wallet as { reservedBalance?: number } | null)?.reservedBalance || 0);

  return {
    currency: 'INR',
    todayEarnings: roundInr(today.delivery + today.tips + today.other),
    todayDelivery: roundInr(today.delivery),
    todayTips: roundInr(today.tips),
    weeklyEarnings: roundInr(week.delivery + week.tips + week.other),
    weeklyDelivery: roundInr(week.delivery),
    weeklyTips: roundInr(week.tips),
    totalDeliveryEarnings: roundInr(Math.max(0, all.delivery)),
    totalTips: roundInr(Math.max(0, all.tips)),
    totalEarnings: roundInr(Math.max(0, all.delivery + all.tips + all.other)),
    availableBalance: available,
    pendingEarnings: pending,
    reservedBalance: reserved,
    withdrawals: withdrawals.map((row) => ({
      id: String(row._id),
      amount: roundInr(row.amount),
      status: row.status,
      rejectionReason: row.rejectionReason || null,
      notes: row.notes || null,
      createdAt: row.createdAt,
      paidAt: row.paidAt || null,
    })),
    payouts: payouts.map(toPayoutRow),
    transactions: transactions.map((raw) => {
      const row = raw as LedgerRow;
      return {
        id: String(row._id),
        type: row.type,
        category: bucketOf(row),
        amount: roundInr(row.amount || 0),
        status: row.status,
        description: row.description,
        referenceId: row.referenceId || null,
        createdAt: row.createdAt,
      };
    }),
  };
}
