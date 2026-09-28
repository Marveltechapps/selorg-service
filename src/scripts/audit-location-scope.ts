/**
 * Pre-rollout report for location scoping. Read-only — it changes nothing.
 *
 * Answers the two questions that decide whether the scope enforcement can be turned on safely:
 *
 *   1. Which dashboard logins would be locked out?  A location role (warehouse / darkstore /
 *      production) with no resolvable location is refused at login by design, so these accounts
 *      need an assignment first.
 *   2. Which operational rows are unreachable?  Rows whose warehouseKey / store_id matches no
 *      user's assignment are now invisible to everyone but a super admin. Previously the
 *      DASHBOARD_WAREHOUSE_KEY default made some of them visible to whoever held that default.
 *
 *   npx ts-node --transpile-only src/scripts/audit-location-scope.ts
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { DashboardLoginUser } from '../modules/admin/admin-login.model';
import { buildScopeForUser, scopeIsUnassigned } from '../modules/admin/admin-scope.service';
import { listLocations, toScopeKey } from '../modules/locations/location-registry.service';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const DIM = '\x1b[2m';
const OFF = '\x1b[0m';

/** Collections keyed by `warehouseKey`, and the dark-store ones keyed by `store_id`. */
const WAREHOUSE_COLLECTIONS = ['grns', 'picklists', 'inventory_items', 'storage_locations', 'stock_alerts', 'qc_inspections'];
const DARKSTORE_COLLECTIONS = ['darkstore_inventory_items', 'darkstore_orders', 'darkstore_picklists', 'darkstore_grns'];

async function distinctKeys(collection: string, field: string): Promise<Array<{ key: string; count: number }>> {
  const db = mongoose.connection.db;
  if (!db) return [];
  const exists = await db.listCollections({ name: collection }).hasNext();
  if (!exists) return [];
  const rows = await db
    .collection(collection)
    .aggregate([{ $group: { _id: `$${field}`, count: { $sum: 1 } } }, { $sort: { count: -1 } }])
    .toArray();
  return rows.map((r) => ({ key: r._id === null || r._id === undefined ? '(missing)' : String(r._id), count: r.count as number }));
}

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI is not set.');
  await mongoose.connect(uri);
  console.log(`${DIM}Connected. This report is read-only.${OFF}\n`);

  // ── 1. Registry ────────────────────────────────────────────────────────────
  const locations = await listLocations();
  console.log(`${YELLOW}Location registry${OFF} (${locations.length} rows)`);
  for (const l of locations) {
    console.log(`  ${l.active ? ' ' : `${DIM}inactive${OFF} `}${l.type.padEnd(9)} ${l.code.padEnd(14)} key=${l.key.padEnd(16)} ${l.name}`);
  }

  // ── 2. Logins ──────────────────────────────────────────────────────────────
  const users = await DashboardLoginUser.find({}).select('email role assignedStores primaryStoreId hubKey').lean();
  const blocked: string[] = [];
  const assignedKeys = new Set<string>();

  console.log(`\n${YELLOW}Dashboard logins${OFF} (${users.length})`);
  for (const u of users) {
    const scope = await buildScopeForUser({
      role: u.role,
      assignedStores: u.assignedStores || [],
      primaryStoreId: u.primaryStoreId || '',
      hubKey: u.hubKey || '',
    });
    for (const k of [...scope.warehouseKeys, ...scope.storeIds]) assignedKeys.add(toScopeKey(k));

    if (scopeIsUnassigned(scope)) {
      blocked.push(`${u.email} (${u.role})`);
      console.log(`  ${RED}BLOCKED${OFF}  ${String(u.email).padEnd(34)} ${String(u.role).padEnd(14)} no resolvable location`);
    } else {
      const keys = [...scope.warehouseKeys, ...scope.storeIds].join(', ') || '(all)';
      console.log(`  ${GREEN}ok${OFF}       ${String(u.email).padEnd(34)} ${String(u.role).padEnd(14)} ${scope.mode.padEnd(8)} ${keys}`);
    }
  }

  // ── 3. Orphaned operational data ───────────────────────────────────────────
  console.log(`\n${YELLOW}Operational keys in use${OFF}`);
  let orphanRows = 0;
  const report = async (collections: string[], field: string) => {
    for (const c of collections) {
      for (const { key, count } of await distinctKeys(c, field)) {
        const known = key !== '(missing)' && assignedKeys.has(toScopeKey(key));
        if (!known) orphanRows += count;
        const mark = known ? `${GREEN}reachable  ${OFF}` : `${RED}unreachable${OFF}`;
        console.log(`  ${mark} ${c}.${field} = ${key.padEnd(20)} ${count} row(s)`);
      }
    }
  };
  await report(WAREHOUSE_COLLECTIONS, 'warehouseKey');
  await report(DARKSTORE_COLLECTIONS, 'store_id');

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log(`\n${YELLOW}Summary${OFF}`);
  console.log(`  logins that cannot sign in until assigned: ${blocked.length ? RED : GREEN}${blocked.length}${OFF}`);
  for (const b of blocked) console.log(`    - ${b}`);
  console.log(`  rows reachable by no one but a super admin: ${orphanRows ? RED : GREEN}${orphanRows}${OFF}`);
  if (blocked.length || orphanRows) {
    console.log(
      `\n${DIM}Fix before rollout: set assignedStores/primaryStoreId on the blocked logins, and\n` +
        `either assign someone to the unreachable keys or re-key those rows to a real location.${OFF}`,
    );
  }

  await mongoose.disconnect();
  process.exit(blocked.length || orphanRows ? 1 : 0);
}

main().catch(async (err) => {
  console.error(`${RED}Audit failed:${OFF}`, (err as Error).message);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
