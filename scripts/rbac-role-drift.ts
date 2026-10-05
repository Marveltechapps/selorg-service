/**
 * Read-only: compares each system role's persisted grants (Role.permissions) with the registry
 * defaults, so a live RBAC run can tell "policy bug" apart from "role was edited in the UI".
 *
 *   npx ts-node --transpile-only scripts/rbac-role-drift.ts
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { Role } from '../src/modules/admin/role.model';
import { ROLE_DEFINITIONS, defaultPermissionsFor } from '../src/config/rbac';

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI / MONGO_URI is not set.');
  await mongoose.connect(uri);
  for (const def of ROLE_DEFINITIONS) {
    const doc = await Role.findOne({ systemKey: def.key }).select('permissions').lean<{ permissions?: string[] }>();
    const stored = new Set(doc?.permissions ?? []);
    const defaults = new Set(defaultPermissionsFor(def.key));
    const extra = [...stored].filter((p) => !defaults.has(p));
    const missing = [...defaults].filter((p) => !stored.has(p));
    console.log(`${def.key.padEnd(20)} stored=${stored.size} default=${defaults.size} extra=${extra.length} missing=${missing.length}`);
    if (extra.length) console.log(`  extra:   ${extra.join(', ')}`);
    if (missing.length) console.log(`  missing: ${missing.join(', ')}`);
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
