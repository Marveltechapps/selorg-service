import { RefundRequest } from './refund-request.model';
import { logger } from '../../utils/logger';

const LEGACY_INDEX = 'orderId_1_transactionId_1';

/**
 * The 14:21 backend stored a captured payment id in `providerReference`, which Finance
 * reads as "the refund was already sent". It also left a unique index on that pair.
 * Run once per database; later starts find nothing left to change.
 */
export async function repairLegacyCancelRefunds(): Promise<void> {
  const collection = RefundRequest.collection;
  try {
    const indexes = await collection.indexes();
    if (indexes.some((index) => index.name === LEGACY_INDEX)) {
      await collection.dropIndex(LEGACY_INDEX);
      logger.info('[Refunds] Dropped legacy unique index', { index: LEGACY_INDEX });
    }
  } catch (err) {
    logger.warn('[Refunds] Could not drop legacy unique index', { error: (err as Error).message });
  }

  // The faulty build started writing rows at 14:21 and stayed live until the
  // corrected upload checked at 12:19 the next day.
  const LEGACY_BUILD_START = new Date('2026-10-23T14:21:00+05:30');
  const LEGACY_BUILD_END = new Date('2026-10-24T12:19:00+05:30');

  const rows = await RefundRequest.find({
    refundMethod: 'original_payment',
    status: { $nin: ['completed', 'processed'] },
    createdAt: { $gte: LEGACY_BUILD_START, $lt: LEGACY_BUILD_END },
    providerReference: { $type: 'string', $gt: '' },
  })
    .select('providerReference transactionId sourceTxnId')
    .lean();

  const ops = rows.flatMap((row) => {
    const reference = String(row.providerReference || '').trim();
    const source = String(row.sourceTxnId || '').trim();
    const transactionId = String(row.transactionId || '').trim();
    const storedCaptureId = Boolean(source) && reference === source;
    const legacyCaptureId = !source && Boolean(transactionId) && reference === transactionId;
    if (!reference || (!storedCaptureId && !legacyCaptureId)) return [];
    return [{
      updateOne: {
        filter: { _id: row._id, providerReference: reference },
        update: { $set: { providerReference: '', sourceTxnId: source || reference } },
      },
    }];
  });

  if (!ops.length) return;
  const result = await RefundRequest.bulkWrite(ops);
  logger.info('[Refunds] Cleared captured payment ids stored as sent refunds', {
    matched: ops.length,
    modified: result.modifiedCount,
  });
}
