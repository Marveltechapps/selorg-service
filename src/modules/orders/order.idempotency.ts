import mongoose, { Schema, Document } from 'mongoose';
import type { Request } from 'express';
import { logger } from '../../utils/logger';

export interface ICustomerOrderIdempotency extends Document {
  userId: mongoose.Types.ObjectId;
  key: string;
  response: unknown;
  statusCode: number;
  status: 'in_progress' | 'complete';
  createdAt: Date;
  updatedAt: Date;
}

const CustomerOrderIdempotencySchema = new Schema<ICustomerOrderIdempotency>(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    key: { type: String, required: true },
    response: { type: Schema.Types.Mixed, default: null },
    statusCode: { type: Number, default: 0 },
    status: { type: String, enum: ['in_progress', 'complete'], default: 'in_progress' },
  },
  { timestamps: true, collection: 'customer_order_idempotency' },
);

CustomerOrderIdempotencySchema.index({ userId: 1, key: 1 }, { unique: true });
CustomerOrderIdempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 });

export const CustomerOrderIdempotency =
  (mongoose.models.CustomerOrderIdempotency as mongoose.Model<ICustomerOrderIdempotency>) ||
  mongoose.model<ICustomerOrderIdempotency>('CustomerOrderIdempotency', CustomerOrderIdempotencySchema);

export function readCustomerIdempotencyKey(req: Request): string | null {
  const raw = req.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = String(value || '').trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

export type IdempotencyRecordView = { statusCode?: number | null; response?: unknown } | null | undefined;

/** A stored 2xx body can be replayed. A claim with no status code is still running. */
export function classifyIdempotencyRecord(existing: IdempotencyRecordView): 'replay' | 'in_progress' | 'missing' {
  if (!existing) return 'missing';
  const statusCode = Number(existing.statusCode) || 0;
  if (statusCode >= 200 && statusCode < 300 && existing.response !== undefined && existing.response !== null) {
    return 'replay';
  }
  return 'in_progress';
}

const WAIT_SLICE_MS = 150;
const WAIT_ATTEMPTS = 12;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type IdempotencyClaim =
  | { kind: 'reserved' }
  | { kind: 'replay'; body: unknown; statusCode: number }
  | { kind: 'in_progress' };

/**
 * Insert the key before the order is created. A concurrent retry hits the unique
 * index and either replays the finished order or is told the first request is
 * still running — it must not create a second order.
 */
export async function claimCustomerOrderIdempotency(userId: string, key: string): Promise<IdempotencyClaim> {
  const filter = { userId: new mongoose.Types.ObjectId(userId), key };
  try {
    await CustomerOrderIdempotency.create({
      ...filter,
      status: 'in_progress',
      response: null,
      statusCode: 0,
    });
    return { kind: 'reserved' };
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }

  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
    const existing = await CustomerOrderIdempotency.findOne(filter).lean();
    const outcome = classifyIdempotencyRecord(existing);
    if (outcome === 'replay' && existing) {
      return { kind: 'replay', body: existing.response, statusCode: existing.statusCode || 201 };
    }
    if (outcome === 'missing') {
      try {
        await CustomerOrderIdempotency.create({
          ...filter,
          status: 'in_progress',
          response: null,
          statusCode: 0,
        });
        return { kind: 'reserved' };
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
      }
    }
    await delay(WAIT_SLICE_MS);
  }
  return { kind: 'in_progress' };
}

export async function completeCustomerOrderIdempotency(
  userId: string,
  key: string,
  body: unknown,
  statusCode = 201,
): Promise<void> {
  try {
    await CustomerOrderIdempotency.updateOne(
      { userId: new mongoose.Types.ObjectId(userId), key },
      { $set: { response: body, statusCode, status: 'complete' } },
    );
  } catch (err) {
    logger.warn('[order-idempotency] persist failed', { error: (err as Error).message });
  }
}

export async function releaseCustomerOrderIdempotency(userId: string, key: string): Promise<void> {
  await CustomerOrderIdempotency.deleteOne({
    userId: new mongoose.Types.ObjectId(userId),
    key,
    statusCode: 0,
  }).catch((err) => {
    logger.warn('[order-idempotency] could not release claim', { error: (err as Error).message });
  });
}
