import crypto from 'crypto';
import mongoose from 'mongoose';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export type PublicIdPrefix = 'CUS' | 'PKR' | 'RDR' | 'USR';

type IdDoc = { _id: unknown; uniqueId?: string | null };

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
function ensureUniqueIdPath(model: mongoose.Model<unknown>): void {
  if (!model.schema.path('uniqueId')) {
    model.schema.add({ uniqueId: { type: String } });
  }
}

export async function claimPublicId(
  model: mongoose.Model<unknown>,
  id: unknown,
  prefix: PublicIdPrefix,
): Promise<string> {
  ensureUniqueIdPath(model);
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
  model: mongoose.Model<unknown>,
  docs: T[],
  prefixFor: (doc: T) => PublicIdPrefix,
): Promise<void> {
  const missing = docs.filter((doc) => !doc.uniqueId);
  await Promise.all(
    missing.map(async (doc) => {
      doc.uniqueId = await claimPublicId(model, doc._id, prefixFor(doc));
    }),
  );
}
