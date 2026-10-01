/**
 * Creates (or refreshes) one dashboard login per RBAC role so every role can be signed into and
 * tested end to end. Location roles are attached to a real, active warehouse / dark store from
 * the location registry, and the stall manager to a real active container stall.
 *
 *   RBAC_TEST_PASSWORD='<strong password>' npx ts-node --transpile-only src/scripts/seed-rbac-test-users.ts
 *
 * Optional: RBAC_TEST_EMAIL_DOMAIN (default selorg.test). Idempotent — re-running resets the
 * password and assignment of the same accounts.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { DashboardLoginUser } from '../modules/admin/admin-login.model';
import { AdminDirectoryUser } from '../modules/admin/admin-directory.model';
import { Role } from '../modules/admin/role.model';
import { ContainerStall } from '../modules/stall-managers/stall.model';
import { listLocations } from '../modules/locations/location-registry.service';
import { ensureSystemRoles } from '../modules/admin/rbac.service';
import { ROLE_DEFINITIONS } from '../config/rbac';

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI / MONGO_URI is not set.');
  const password = process.env.RBAC_TEST_PASSWORD || '';
  if (password.length < 10) throw new Error('Set RBAC_TEST_PASSWORD (at least 10 characters).');
  const domain = process.env.RBAC_TEST_EMAIL_DOMAIN || 'selorg.test';

  await mongoose.connect(uri);
  await ensureSystemRoles();

  const locations = (await listLocations()).filter((l) => l.active);
  const warehouse = locations.find((l) => l.type === 'warehouse');
  const darkstore = locations.find((l) => l.type === 'darkstore');
  const stall = await ContainerStall.findOne({ status: 'active' }).lean();
  const hashed = await bcrypt.hash(password, 10);
  const rows: string[][] = [];

  for (const def of ROLE_DEFINITIONS) {
    const email = `rbac.${def.key.replace(/_/g, '-')}@${domain}`;
    let locationKey = '';
    let metadata: Record<string, string> | undefined;
    let note = '';

    if (def.scope === 'warehouse') {
      if (!warehouse) note = 'SKIPPED: no active warehouse in the registry';
      locationKey = warehouse?.key ?? '';
    } else if (def.scope === 'darkstore') {
      if (!darkstore) note = 'SKIPPED: no active dark store in the registry';
      locationKey = darkstore?.key ?? '';
    } else if (def.scope === 'stall') {
      if (stall) {
        locationKey = stall.darkStoreCode;
        metadata = {
          stallId: String(stall._id),
          stallCode: stall.code,
          stallName: stall.name,
          darkStoreId: String(stall.darkStoreId),
          darkStoreCode: stall.darkStoreCode,
          darkStoreName: stall.darkStoreName,
          areaName: stall.areaName,
          phone: '',
        };
      } else {
        note = 'no active container stall — signs in with an empty stall';
      }
    }
    if (note.startsWith('SKIPPED')) {
      rows.push([def.name, email, '-', note]);
      continue;
    }

    const roleDoc = await Role.findOne({ systemKey: def.key }).select('_id permissions').lean();
    const stores = locationKey ? [locationKey] : [];

    await DashboardLoginUser.findOneAndUpdate(
      { email },
      { email, password: hashed, name: `RBAC ${def.name}`, role: def.loginRole, assignedStores: stores, primaryStoreId: locationKey, hubKey: locationKey, metadata },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    await AdminDirectoryUser.findOneAndUpdate(
      { email },
      {
        email,
        password: hashed,
        name: `RBAC ${def.name}`,
        department: 'QA',
        role: def.loginRole,
        roleId: roleDoc?._id ?? null,
        permissions: roleDoc?.permissions ?? [],
        status: 'active',
        emailVerified: true,
        assignedStores: stores,
        primaryStoreId: locationKey,
        metadata,
        notes: 'RBAC test account',
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    if (def.scope === 'stall' && stall) {
      const manager = await AdminDirectoryUser.findOne({ email }).select('_id').lean();
      if (manager && !stall.managerUserId) await ContainerStall.updateOne({ _id: stall._id }, { managerUserId: manager._id });
    }
    rows.push([def.name, email, locationKey || 'global', note]);
  }

  console.log('\nRBAC test users (password from RBAC_TEST_PASSWORD):');
  for (const [name, email, scope, note] of rows) console.log(`  ${name!.padEnd(20)} ${email!.padEnd(40)} ${scope!.padEnd(16)} ${note}`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
