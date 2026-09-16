import { PickerUser } from './picker.models';
import { normalizePickerGender } from './picker.gender';
import { logger } from '../../utils/logger';

/**
 * One-time rewrite of title-case / unknown gender strings so later `user.save()`
 * (OTP login, training, onboarding submit) cannot fail enum validation.
 */
export async function normalizeStoredPickerGenders(): Promise<void> {
  const docs = await PickerUser.find({
    gender: { $exists: true, $nin: [null, '', 'male', 'female', 'other'] },
  })
    .select('_id gender')
    .lean();

  if (!docs.length) return;

  const ops = docs.map((doc) => {
    const next = normalizePickerGender(doc.gender);
    return next
      ? { updateOne: { filter: { _id: doc._id }, update: { $set: { gender: next } } } }
      : { updateOne: { filter: { _id: doc._id }, update: { $unset: { gender: 1 } } } };
  });

  const result = await PickerUser.bulkWrite(ops);
  logger.info('[Picker] Normalized stored gender values', {
    matched: docs.length,
    modified: result.modifiedCount,
  });
}
