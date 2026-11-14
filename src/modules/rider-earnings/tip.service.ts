import mongoose, { type ClientSession } from 'mongoose';
import { Order } from '../orders/order.model';
import { PickerNotification, PickerTransaction, PickerWallet } from '../picker/picker.models';
import { emitToPicker } from '../../services/realtime.service';
import { logger } from '../../utils/logger';
import { isDuplicateKey, runLedger } from './ledger';
import {
  clawbackReference,
  roundInr,
  shouldReverseTip,
  tipCreditDecision,
  tipReference,
  type TipOrderShape,
} from './tip.rules';

export type TipCreditStatus = 'credited' | 'pending' | 'duplicate' | 'skipped';

export interface TipCreditResult {
  status: TipCreditStatus;
  reason?: string;
  amount?: number;
  transactionId?: string;
}

function oid(id: string): mongoose.Types.ObjectId {
  return new mongoose.Types.ObjectId(id);
}

async function findTxn(
  filter: Record<string, unknown>,
  session: ClientSession | null,
) {
  const query = PickerTransaction.findOne(filter);
  if (session) query.session(session);
  return query;
}

async function notifyRider(riderId: string, title: string, body: string, data: Record<string, unknown>): Promise<void> {
  try {
    await PickerNotification.create({
      userId: oid(riderId),
      type: 'earnings.tip',
      title,
      body,
      data,
      read: false,
    });
  } catch (err) {
    logger.warn('tip notification was not saved', { riderId, error: (err as Error).message });
  }
  try {
    const wallet = await PickerWallet.findOne({ userId: oid(riderId) }).select('availableBalance pendingBalance totalTips').lean() as {
      availableBalance?: number; pendingBalance?: number; totalTips?: number;
    } | null;
    emitToPicker(riderId, 'earnings:updated', {
      reason: data.reason || 'tip',
      availableBalance: roundInr(wallet?.availableBalance || 0),
      pendingBalance: roundInr(wallet?.pendingBalance || 0),
      totalTips: roundInr(wallet?.totalTips || 0),
      orderId: data.orderId,
    });
  } catch (err) {
    logger.warn('tip earnings socket was not emitted', { riderId, error: (err as Error).message });
  }
}

async function rememberSettlement(
  orderId: string,
  settlement: Record<string, unknown>,
  session: ClientSession | null,
): Promise<void> {
  await Order.updateOne(
    { _id: orderId },
    { $set: { tipSettlement: settlement } },
    session ? { session } : undefined,
  );
}

export async function creditTipForDeliveredOrder(
  order: TipOrderShape,
  options?: { pending?: boolean },
): Promise<TipCreditResult> {
  const orderId = String(order._id || '');
  if (!mongoose.isValidObjectId(orderId)) return { status: 'skipped', reason: 'invalid_order' };
  const decision = tipCreditDecision(order, { pendingReview: options?.pending === true });
  if (decision.action !== 'credit') {
    logger.info('delivery tip not credited', { orderId, reason: decision.reason });
    return { status: 'skipped', reason: decision.reason };
  }

  const referenceId = tipReference(orderId);
  const label = order.orderNumber || orderId;
  try {
    const result = await runLedger(async (session) => {
      const existing = await findTxn({ userId: oid(decision.riderId), type: 'credit', referenceId }, session);
      if (existing) {
        if (!order.tipSettlement?.status) {
          await rememberSettlement(orderId, {
            status: existing.status === 'pending' ? 'pending' : 'credited',
            amount: roundInr(existing.amount),
            riderId: oid(decision.riderId),
            referenceId,
            transactionId: existing._id,
            settledAt: existing.createdAt || new Date(),
          }, session);
        }
        return { status: 'duplicate' as const, amount: roundInr(existing.amount), transactionId: String(existing._id) };
      }

      const status = decision.pending ? 'pending' : 'completed';
      let created;
      try {
        const docs = await PickerTransaction.create([{
          userId: oid(decision.riderId),
          type: 'credit',
          amount: decision.amount,
          description: `Customer tip for ${label}`,
          referenceId,
          orderId: oid(orderId),
          category: 'tip',
          status,
          currency: 'INR',
        }], session ? { session } : undefined);
        created = docs[0];
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        return { status: 'duplicate' as const, amount: decision.amount };
      }

      const inc = decision.pending
        ? { pendingBalance: decision.amount }
        : { availableBalance: decision.amount, totalEarnings: decision.amount, totalTips: decision.amount };
      await PickerWallet.findOneAndUpdate(
        { userId: oid(decision.riderId) },
        { $inc: inc, $setOnInsert: { userId: oid(decision.riderId), currency: 'INR' } },
        { upsert: true, session: session || undefined },
      );
      await rememberSettlement(orderId, {
        status: decision.pending ? 'pending' : 'credited',
        amount: decision.amount,
        riderId: oid(decision.riderId),
        referenceId,
        transactionId: created?._id,
        settledAt: new Date(),
      }, session);
      return {
        status: (decision.pending ? 'pending' : 'credited') as TipCreditStatus,
        amount: decision.amount,
        transactionId: created?._id ? String(created._id) : undefined,
        riderId: decision.riderId,
      };
    });

    if (result.status === 'credited' || result.status === 'pending') {
      const riderId = decision.riderId;
      const title = result.status === 'pending' ? 'Tip waiting for review' : 'Customer tip added';
      const body = result.status === 'pending'
        ? `₹${decision.amount} tip for ${label} is on hold until the delivery is confirmed.`
        : `₹${decision.amount} tip for ${label} is in your earnings.`;
      await notifyRider(riderId, title, body, { orderId, reason: 'tip_credit', amount: decision.amount });
      logger.info('delivery tip credited', { orderId, riderId, amount: decision.amount, status: result.status, referenceId });
    }
    return { status: result.status, amount: result.amount, transactionId: result.transactionId, reason: result.status };
  } catch (err) {
    logger.error('delivery tip credit failed', { orderId, error: (err as Error).message });
    throw err;
  }
}

async function applyReversal(
  order: TipOrderShape,
  reason: string,
  session: ClientSession | null,
): Promise<'reversed' | 'none' | 'already'> {
  const orderId = String(order._id || '');
  const referenceId = tipReference(orderId);
  const userId = String(order.tipSettlement?.riderId || order.pickerId || order.riderId || '');
  if (!mongoose.isValidObjectId(userId)) return 'none';
  if (order.tipSettlement?.status === 'reversed') return 'already';

  const credit = await findTxn({ userId: oid(userId), type: 'credit', referenceId }, session);
  if (!credit) return 'none';
  if (credit.status === 'failed') {
    await rememberSettlement(orderId, {
      status: 'reversed',
      amount: roundInr(credit.amount),
      riderId: oid(userId),
      referenceId,
      reversedAt: new Date(),
      reason,
    }, session);
    return 'already';
  }

  if (credit.status === 'pending') {
    credit.status = 'failed';
    await credit.save(session ? { session } : undefined);
    const held = roundInr(credit.amount);
    if (held > 0) {
      await PickerWallet.updateOne({ userId: oid(userId) }, { $inc: { pendingBalance: -held } }, session ? { session } : undefined);
    }
  } else if (credit.status === 'completed') {
    const debitRef = clawbackReference(referenceId);
    const existingDebit = await findTxn({ userId: oid(userId), type: 'debit', referenceId: debitRef }, session);
    if (!existingDebit) {
      const amount = roundInr(credit.amount);
      try {
        await PickerTransaction.create([{
          userId: oid(userId),
          type: 'debit',
          amount,
          description: reason,
          referenceId: debitRef,
          orderId: mongoose.isValidObjectId(orderId) ? oid(orderId) : undefined,
          category: 'clawback',
          status: 'completed',
          currency: 'INR',
        }], session ? { session } : undefined);
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
      }
      await PickerWallet.updateOne(
        { userId: oid(userId) },
        { $inc: { availableBalance: -amount, totalEarnings: -amount, totalTips: -amount } },
        session ? { session } : undefined,
      );
    }
  }

  await rememberSettlement(orderId, {
    status: 'reversed',
    amount: roundInr(credit.amount),
    riderId: oid(userId),
    referenceId,
    transactionId: credit._id,
    reversedAt: new Date(),
    reason,
  }, session);
  return 'reversed';
}

export async function reverseDeliveryTip(order: TipOrderShape, reason: string): Promise<'reversed' | 'none' | 'already'> {
  const orderId = String(order._id || '');
  if (!mongoose.isValidObjectId(orderId)) return 'none';
  const outcome = await runLedger((session) => applyReversal(order, reason, session));
  if (outcome === 'reversed') {
    const riderId = String(order.pickerId || order.riderId || '');
    logger.info('delivery tip reversed', { orderId, reason });
    if (mongoose.isValidObjectId(riderId)) {
      await notifyRider(riderId, 'Tip reversed', reason, { orderId, reason: 'tip_reversal' });
    }
  }
  return outcome;
}

export async function releasePendingDeliveryTip(order: TipOrderShape): Promise<'released' | 'none' | 'already'> {
  const orderId = String(order._id || '');
  const riderId = String(order.pickerId || '');
  if (!mongoose.isValidObjectId(orderId) || !mongoose.isValidObjectId(riderId)) return 'none';
  const referenceId = tipReference(orderId);
  const pending = await PickerTransaction.findOneAndUpdate(
    { userId: oid(riderId), type: 'credit', referenceId, status: 'pending', category: 'tip' },
    { $set: { status: 'completed' } },
    { new: false },
  );
  if (!pending) {
    const paid = await PickerTransaction.findOne({
      userId: oid(riderId), type: 'credit', referenceId, status: 'completed', category: 'tip',
    }).select('_id').lean();
    return paid ? 'already' : 'none';
  }
  const amount = roundInr(pending.amount);
  if (amount > 0) {
    await PickerWallet.updateOne(
      { userId: oid(riderId) },
      { $inc: { pendingBalance: -amount, availableBalance: amount, totalEarnings: amount, totalTips: amount } },
    );
  }
  await Order.updateOne({ _id: orderId }, {
    $set: {
      tipSettlement: {
        status: 'credited',
        amount,
        riderId: oid(riderId),
        referenceId,
        transactionId: pending._id,
        settledAt: new Date(),
      },
    },
  });
  await notifyRider(
    riderId,
    'Customer tip added',
    `₹${amount} tip for ${order.orderNumber || orderId} is in your earnings.`,
    { orderId, reason: 'tip_released', amount },
  );
  logger.info('pending delivery tip released', { orderId, riderId, amount });
  return 'released';
}

/** Loads the order and reverses the tip when the refund or cancellation rules say so. */
export async function considerTipReversal(orderId: string, reason: string): Promise<void> {
  if (!mongoose.isValidObjectId(orderId)) return;
  try {
    const order = await Order.findById(orderId)
      .select('orderNumber status riderStage paymentStatus deliveryTip pickerId riderId refundStatus refundAmount totalBill tipSettlement deliveryProof')
      .lean();
    if (!order || !shouldReverseTip(order as TipOrderShape)) return;
    await reverseDeliveryTip(order as TipOrderShape, reason);
  } catch (err) {
    logger.error('tip reversal failed', { orderId, reason, error: (err as Error).message });
  }
}
