import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import { logger } from './logger';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SEQUENTIAL_WIDTH = 4;

export type PublicIdPrefix = 'CUS' | 'PKR' | 'RDR' | 'USR';

const SEQUENTIAL_PREFIXES = new Set<PublicIdPrefix>(['CUS', 'PKR', 'RDR']);

type IdDoc = { _id: unknown; uniqueId?: string | null };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyModel = mongoose.Model<any>;

interface CounterDoc {
  _id: string;
  seq: number;
}

function counterModel(): mongoose.Model<CounterDoc> {
  const name = 'PublicIdCounter';
  const existing = mongoose.models[name] as mongoose.Model<CounterDoc> | undefined;
  if (existing) return existing;
  const schema = new Schema<CounterDoc>(
    { _id: { type: String }, seq: { type: Number, default: 0 } },
    { collection: 'public_id_counters', versionKey: false },
  );
  return mongoose.model<CounterDoc>(name, schema);
}

export function isSequentialPrefix(prefix: PublicIdPrefix): boolean {
  return SEQUENTIAL_PREFIXES.has(prefix);
}

export function formatSequentialPublicId(prefix: PublicIdPrefix, seq: number): string {
  return `${prefix}-${String(seq).padStart(SEQUENTIAL_WIDTH, '0')}`;
}

const ANY_SEQUENTIAL = new RegExp(`^(CUS|PKR|RDR)-\\d{${SEQUENTIAL_WIDTH},}$`);

export function hasSequentialPublicId(prefix: PublicIdPrefix, value?: string | null): boolean {
  return new RegExp(`^${prefix}-\\d{${SEQUENTIAL_WIDTH},}$`).test(String(value || ''));
}

/** Missing or random codes need a numeric id. An existing PKR-/RDR-/CUS- number is left as-is. */
export function needsSequentialPublicId(prefix: PublicIdPrefix, value?: string | null): boolean {
  if (hasSequentialPublicId(prefix, value)) return false;
  if (value && ANY_SEQUENTIAL.test(String(value))) return false;
  return true;
}

function sequentialPattern(prefix: PublicIdPrefix): RegExp {
  return new RegExp(`^${prefix}-\\d{${SEQUENTIAL_WIDTH},}$`);
}

/** Random code kept for admin directory users (USR-). Workforce and customers use sequential numbers. */
export function mintPublicId(prefix: PublicIdPrefix): string {
  const bytes = crypto.randomBytes(6);
  let body = '';
  for (let i = 0; i < 6; i += 1) body += ALPHABET[bytes[i]! % ALPHABET.length];
  return `${prefix}-${body}`;
}

export function workforcePublicPrefix(role?: string | null): 'PKR' | 'RDR' {
  return role === 'rider' ? 'RDR' : 'PKR';
}

/**
 * Writes a stable public id the first time a person is seen. Later calls return
 * the id already stored, so the code does not change if their role does.
 */
function ensureUniqueIdPath(model: AnyModel): void {
  if (!model.schema.path('uniqueId')) {
    model.schema.add({ uniqueId: { type: String } });
  }
}

async function nextSequentialPublicId(prefix: PublicIdPrefix): Promise<string> {
  const doc = await counterModel().findOneAndUpdate(
    { _id: prefix },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return formatSequentialPublicId(prefix, Number(doc?.seq || 1));
}

async function claimSequentialPublicId(
  model: mongoose.Model<unknown>,
  id: unknown,
  prefix: PublicIdPrefix,
): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const current = (await model.findById(id).select('uniqueId').lean()) as { uniqueId?: string } | null;
    if (!current) break;
    if (!needsSequentialPublicId(prefix, current.uniqueId)) return String(current.uniqueId);

    const uniqueId = await nextSequentialPublicId(prefix);
    const filter = current.uniqueId
      ? { _id: id, uniqueId: current.uniqueId }
      : { _id: id, $or: [{ uniqueId: { $exists: false } }, { uniqueId: null }, { uniqueId: '' }] };
    try {
      const updated = (await model
        .findOneAndUpdate(filter, { $set: { uniqueId } }, { new: true })
        .select('uniqueId')
        .lean()) as { uniqueId?: string } | null;
      if (updated?.uniqueId) return String(updated.uniqueId);
      const again = (await model.findById(id).select('uniqueId').lean()) as { uniqueId?: string } | null;
      if (again && !needsSequentialPublicId(prefix, again.uniqueId)) return String(again.uniqueId);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) continue;
      throw err;
    }
  }
  throw new Error(`Could not assign a unique ${prefix} id`);
}

/**
 * Writes a stable public id the first time a person is seen. Later calls return
 * the id already stored, so the code does not change if their role does.
 * Pickers, riders, and customers get PKR-0001 / RDR-0001 / CUS-0001. An older
 * random code is replaced the next time this runs for that person.
 */
export async function claimPublicId(
  model: AnyModel,
  id: unknown,
  prefix: PublicIdPrefix,
): Promise<string> {
  ensureUniqueIdPath(model);
  if (isSequentialPrefix(prefix)) return claimSequentialPublicId(model, id, prefix);

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const uniqueId = mintPublicId(prefix);
    try {
      const updated = (await model
        .findOneAndUpdate(
          {
            _id: id,
            $or: [{ uniqueId: { $exists: false } }, { uniqueId: null }, { uniqueId: '' }],
          },
          { $set: { uniqueId } },
          { new: true },
        )
        .select('uniqueId')
        .lean()) as { uniqueId?: string } | null;
      if (updated?.uniqueId) return String(updated.uniqueId);
      const existing = (await model.findById(id).select('uniqueId').lean()) as { uniqueId?: string } | null;
      if (existing?.uniqueId) return String(existing.uniqueId);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) continue;
      throw err;
    }
  }
  throw new Error(`Could not assign a unique ${prefix} id`);
}

export async function ensurePublicIds<T extends IdDoc>(
  model: AnyModel,
  docs: T[],
  prefixFor: (doc: T) => PublicIdPrefix,
): Promise<void> {
  const missing = docs.filter((doc) => {
    const prefix = prefixFor(doc);
    if (isSequentialPrefix(prefix)) return needsSequentialPublicId(prefix, doc.uniqueId);
    return !doc.uniqueId;
  });
  await Promise.all(
    missing.map(async (doc) => {
      doc.uniqueId = await claimPublicId(model, doc._id, prefixFor(doc));
    }),
  );
}

async function highestSequentialSeq(
  model: mongoose.Model<unknown>,
  prefix: PublicIdPrefix,
  filter: Record<string, unknown>,
): Promise<number> {
  const rows = await model.aggregate<{ max?: number }>([
    { $match: { ...filter, uniqueId: sequentialPattern(prefix) } },
    {
      $project: {
        seq: {
          $convert: {
            input: { $substrBytes: ['$uniqueId', prefix.length + 1, 12] },
            to: 'int',
            onError: 0,
            onNull: 0,
          },
        },
      },
    },
    { $group: { _id: null, max: { $max: '$seq' } } },
  ]);
  return Number(rows[0]?.max || 0);
}

async function resequence(
  model: mongoose.Model<unknown>,
  prefix: PublicIdPrefix,
  filter: Record<string, unknown>,
): Promise<number> {
  const max = await highestSequentialSeq(model, prefix, filter);
  await counterModel().updateOne({ _id: prefix }, { $max: { seq: max } }, { upsert: true });

  const pending = await model
    .find({ ...filter, uniqueId: { $not: ANY_SEQUENTIAL } })
    .select('_id')
    .sort({ createdAt: 1, _id: 1 })
    .lean();

  for (const doc of pending) {
    await claimSequentialPublicId(model, doc._id, prefix);
  }
  return pending.length;
}

/** Rewrites picker, rider, and customer codes to PKR-0001 / RDR-0001 / CUS-0001, oldest first. */
export async function backfillSequentialPublicIds(): Promise<void> {
  const { PickerUser } = await import('../modules/picker/picker.models');
  const { CustomerUser } = await import('../modules/auth/auth.model');
  const { RiderApplication } = await import('../modules/rider/rider.models');

  const pickers = await resequence(PickerUser, 'PKR', { workforceRole: { $ne: 'rider' } });
  const riderFloor = Math.max(
    await highestSequentialSeq(PickerUser, 'RDR', { workforceRole: 'rider' }),
    await highestSequentialSeq(RiderApplication, 'RDR', {}),
  );
  await counterModel().updateOne({ _id: 'RDR' }, { $max: { seq: riderFloor } }, { upsert: true });
  const riders = await resequence(PickerUser, 'RDR', { workforceRole: 'rider' });
  const applications = await resequence(RiderApplication, 'RDR', {});
  const customers = await resequence(CustomerUser as unknown as mongoose.Model<unknown>, 'CUS', {});

  if (pickers || riders || applications || customers) {
    logger.info('Assigned sequential public ids', { pickers, riders, applications, customers });
  }
}
