import mongoose from 'mongoose';
import type { Request } from 'express';
import { PickerIdempotencyRecord } from './picker.rider.models';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';

/**
 * `Idempotency-Key` support for the mutating rider actions where a retry after a
 * flaky mobile connection must not double-apply: order accept/complete, bulk
 * deliver/fail and cash deposits.
 *
 * The key is claimed before the handler runs. A replay with the same key returns
 * the stored body. A second call that arrives while the first is still running
 * is refused, so it cannot apply the delivery twice.
 */

export function readIdempotencyKey(req: Request): string | null {
  const raw = req.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = String(value || '').trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

/**
 * Runs `handler` at most once per (picker, scope, key). Without a key the
 * handler simply runs, so clients that do not send one are unaffected.
 */
export async function withIdempotency<T>(
  pickerId: string,
  scope: string,
  key: string | null,
  handler: () => Promise<T>,
): Promise<{ result: T; replayed: boolean }> {
  if (!key) return { result: await handler(), replayed: false };

  const filter = { pickerId: new mongoose.Types.ObjectId(pickerId), scope, key };

  // Claim the key before the handler runs. Check-then-run let two retries of
  // the same delivery both credit the rider.
  try {
    await PickerIdempotencyRecord.create({
      ...filter,
      response: { pending: true },
      statusCode: 0,
    });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    const existing = await PickerIdempotencyRecord.findOne(filter).lean();
    if (existing && existing.statusCode) {
      return { result: existing.response as T, replayed: true };
    }
    throw new AppError('This request is already in progress', 409, 'IDEMPOTENCY_IN_PROGRESS');
  }

  try {
    const result = await handler();
    await PickerIdempotencyRecord.updateOne(filter, { $set: { response: result, statusCode: 200 } });
    return { result, replayed: false };
  } catch (err) {
    await PickerIdempotencyRecord.deleteOne(filter).catch((deleteErr) => {
      logger.warn('[PickerIdempotency] could not release claim', {
        scope,
        error: (deleteErr as Error).message,
      });
    });
    throw err;
  }
}
