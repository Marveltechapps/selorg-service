import mongoose, { type ClientSession } from 'mongoose';
import { logger } from '../../utils/logger';

function transactionsUnsupported(err: unknown): boolean {
  const message = String((err as Error)?.message || err);
  return /Transaction numbers are only allowed|replica set member|Transaction support/i.test(message);
}

/**
 * Runs a wallet mutation in a MongoDB transaction when the deployment supports it.
 * Standalone servers fall back to a single-document write. Callers must stay idempotent
 * because `withTransaction` can retry the callback.
 */
export async function runLedger<T>(work: (session: ClientSession | null) => Promise<T>): Promise<T> {
  let session: ClientSession | null = null;
  try {
    session = await mongoose.startSession();
  } catch (err) {
    logger.warn('wallet ledger session unavailable', { error: (err as Error).message });
    return work(null);
  }
  try {
    const value = await session.withTransaction(() => work(session));
    return value as T;
  } catch (err) {
    if (transactionsUnsupported(err)) {
      logger.warn('wallet ledger fell back to a non-transactional write', { error: (err as Error).message });
      return work(null);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

export function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number })?.code === 11000;
}

export async function ensureRiderEarningsIndexes(): Promise<void> {
  const { PickerTransaction } = await import('../picker/picker.models');
  const { RiderWeeklyPayout } = await import('./weekly-payout.model');
  try {
    await PickerTransaction.collection.createIndex(
      { userId: 1, referenceId: 1, type: 1 },
      {
        unique: true,
        partialFilterExpression: { referenceId: { $type: 'string' } },
        name: 'uniq_picker_txn_user_ref_type',
      },
    );
  } catch (err) {
    logger.error('picker transaction idempotency index was not created', { error: (err as Error).message });
  }
  try {
    await PickerTransaction.collection.createIndex({ category: 1, createdAt: -1 }, { name: 'picker_txn_category_created' });
    await PickerTransaction.collection.createIndex({ orderId: 1 }, { name: 'picker_txn_order' });
  } catch (err) {
    logger.warn('picker transaction lookup indexes were not created', { error: (err as Error).message });
  }
  try {
    await RiderWeeklyPayout.createIndexes();
  } catch (err) {
    logger.error('rider weekly payout indexes were not created', { error: (err as Error).message });
  }
}
