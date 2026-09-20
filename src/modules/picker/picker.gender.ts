export const PICKER_GENDERS = ['male', 'female', 'other'] as const;
export type PickerGender = (typeof PICKER_GENDERS)[number];

const ALLOWED = new Set<string>(PICKER_GENDERS);

/** Canonical stored gender: Male → male, Female → female, Other → other. */
export function normalizePickerGender(value: unknown): PickerGender | undefined {
  if (value == null) return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  const key = raw.toLowerCase();
  if (ALLOWED.has(key)) return key as PickerGender;
  return undefined;
}

/** Mutates a picker-like object so `gender` is canonical (or cleared if unknown). */
export function applyNormalizedGender<T extends { gender?: unknown }>(doc: T): T {
  if (doc.gender == null || doc.gender === '') return doc;
  const next = normalizePickerGender(doc.gender);
  (doc as { gender?: PickerGender }).gender = next;
  return doc;
}
