import mongoose, { Schema, Document } from 'mongoose';
import type { Request } from 'express';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';

export interface IHHDIdempotencyRecord extends Document {
  userId: mongoose.Types.ObjectId;
  scope: string;
  key: string;
  response: unknown;
  statusCode: number;
  createdAt: Date;
  updatedAt: Date;
}

const HHDIdempotencySchema = new Schema<IHHDIdempotencyRecord>(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    scope: { type: String, required: true },
    key: { type: String, required: true },
    response: { type: Schema.Types.Mixed, required: true },
    statusCode: { type: Number, default: 200 },
  },
  { timestamps: true, collection: 'hhd_idempotency' },
);

HHDIdempotencySchema.index({ userId: 1, scope: 1, key: 1 }, { unique: true });
HHDIdempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 });

export const HHDIdempotencyRecord =
  (mongoose.models.HHDIdempotencyRecord as mongoose.Model<IHHDIdempotencyRecord>) ||
  mongoose.model<IHHDIdempotencyRecord>('HHDIdempotencyRecord', HHDIdempotencySchema);

export function readIdempotencyKey(req: Request): string | null {
  const raw = req.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = String(value || '').trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

export async function withHhdIdempotency<T>(
  userId: string,
  scope: string,
  key: string | null,
  handler: () => Promise<{ body: T; statusCode?: number }>,
): Promise<{ body: T; statusCode: number; replayed: boolean }> {
  if (!key) {
    const result = await handler();
    return { body: result.body, statusCode: result.statusCode ?? 200, replayed: false };
  }

  const filter = {
    userId: new mongoose.Types.ObjectId(userId),
    scope,
    key,
  };

  // Claim the key before the handler runs so two parallel calls cannot both succeed.
  try {
    await HHDIdempotencyRecord.create({
      ...filter,
      response: { pending: true },
      statusCode: 0,
    });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    const existing = await HHDIdempotencyRecord.findOne(filter).lean();
    if (existing && existing.statusCode) {
      return {
        body: existing.response as T,
        statusCode: existing.statusCode,
        replayed: true,
      };
    }
    throw new AppError('This request is already in progress', 409, 'IDEMPOTENCY_IN_PROGRESS');
  }

  try {
    const result = await handler();
    const statusCode = result.statusCode ?? 200;
    await HHDIdempotencyRecord.updateOne(filter, { $set: { response: result.body, statusCode } });
    return { body: result.body, statusCode, replayed: false };
  } catch (err) {
    await HHDIdempotencyRecord.deleteOne(filter).catch((deleteErr) => {
      logger.warn('[HHD Idempotency] could not release claim', {
        scope,
        error: (deleteErr as Error).message,
      });
    });
    throw err;
  }
}
