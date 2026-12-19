/**
 * Print SHA-256 fingerprints of this deployment's brand secrets, so ANOTHER
 * brand's deployment can refuse to start if it reuses one of them.
 *
 * Usage (run on the Selorg host, with the Selorg environment loaded):
 *   npx tsx src/scripts/brand-secret-fingerprints.ts
 * Copy the printed `FOREIGN_SECRET_FINGERPRINTS=...` line into the Sodakku
 * deployment's secret store (and vice versa).
 *
 * Only one-way hashes are printed, never secret values. All listed secrets are
 * expected to be high-entropy random values; do not use this for short or
 * guessable values.
 */
import '../config/env';
import { BRAND_SECRET_ENV_VARS, secretFingerprint } from '../config/brand-isolation';
import { getBrandId } from '../config/brand';

const present = BRAND_SECRET_ENV_VARS.filter((key) => String(process.env[key] ?? '').trim());
const digests = present.map((key) => secretFingerprint(String(process.env[key]).trim()));

console.log(`# Brand: ${getBrandId()} — fingerprints of ${present.length} secret(s): ${present.join(', ') || 'none'}`);
console.log(`FOREIGN_SECRET_FINGERPRINTS=${digests.join(',')}`);
