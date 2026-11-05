/**
 * Builds a field-clear plan from a cleanup snapshot.
 * The plan contains collection names, document ids, and field names only.
 */
const SENSITIVE_FIELDS = ['sessionToken', 'tokenHash', 'otpHash', 'locationOtp', 'refreshToken'];

export function planExposedCredentialRevocation(snapshot) {
  const plan = [];
  for (const bucket of ['deleted', 'modified']) {
    const groups = snapshot?.[bucket];
    if (!groups || typeof groups !== 'object') continue;
    for (const [collection, docs] of Object.entries(groups)) {
      if (!Array.isArray(docs)) continue;
      for (const doc of docs) {
        if (!doc || doc._id === undefined || doc._id === null) continue;
        const unset = SENSITIVE_FIELDS.filter((field) => {
          const value = doc[field];
          return typeof value === 'string' ? value.length > 0 : value !== undefined && value !== null;
        });
        if (!unset.length) continue;
        plan.push({
          collection,
          id: String(doc._id),
          unset,
        });
      }
    }
  }
  return plan;
}
