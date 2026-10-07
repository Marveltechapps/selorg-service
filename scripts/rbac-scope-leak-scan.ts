/**
 * Read-only cross-scope leak scan.
 *
 * For every location-scoped seeded role account (`rbac.<role>@selorg.test`, created by
 * `npm run seed:rbac-users`), this script:
 *   1. rebuilds the exact JWT claims the login endpoint issues (scope from the stored
 *      assignment via `buildScopeForUser`) and signs them with the admin secret — no password,
 *      no writes;
 *   2. runs the real Express app in-process and calls every GET list endpoint the role is
 *      allowed to call (from `rbac-endpoint-map.json`);
 *   3. scans each JSON response for identifiers (id, key, code, name) of locations OUTSIDE the
 *      caller's scope, in location-typed fields.
 *
 * Any hit is a data leak. Endpoints that return 403 SCOPE_* are recorded as "blocked".
 *
 *   npx ts-node --transpile-only scripts/rbac-scope-leak-scan.ts [--json out.json] [--roles a,b]
 */
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectDB } from '../src/database/mongoose';
import { createApp } from '../src/app';
import { getAdminJwtSecret } from '../src/utils/auth';
import { buildScopeForUser } from '../src/modules/admin/admin-scope.service';
import { listLocations, toScopeKey, type CanonicalLocation } from '../src/modules/locations/location-registry.service';
import { DashboardLoginUser } from '../src/modules/admin/admin-login.model';
import { DarkStore } from '../src/modules/store/dark-store.model';
import type { AdminScope } from '../src/types/express';

interface Endpoint { method: string; path: string; status: string; roles?: string[] }
interface Hit { field: string; value: string; location: string }
interface Row { role: string; path: string; status: number; code?: string; verdict: 'clean' | 'leak' | 'blocked' | 'error' | 'empty' | 'same-as-global'; hits: Hit[]; records: number }

/** Strip volatile fields so two responses can be compared for identical content. */
function stable(body: unknown): string {
  return JSON.stringify(body, (k, v) => (/^(timestamp|requestId|serverNow|generatedAt|updatedAt|now|ts|lastSync|lastActivity|time|duration)$/i.test(k) ? undefined : v));
}

/** True when the payload carries any non-zero number or non-empty list (i.e. real data). */
function hasData(node: unknown): boolean {
  if (Array.isArray(node)) return node.length > 0 && node.some((n) => hasData(n) || (n !== null && typeof n !== 'object'));
  if (node && typeof node === 'object') {
    // Pagination numbers are not data.
    return Object.entries(node).some(([k, v]) => !/^(page|limit|totalPages|pageSize|perPage)$/i.test(k) && hasData(v));
  }
  return typeof node === 'number' ? node !== 0 : false;
}

const DOMAIN = process.env.RBAC_TEST_EMAIL_DOMAIN || 'selorg.test';
const argv = process.argv;
const jsonOut = argv.includes('--json') ? argv[argv.indexOf('--json') + 1] : null;
const onlyRoles = argv.includes('--roles') ? argv[argv.indexOf('--roles') + 1]!.split(',') : null;
const extraPaths = argv.includes('--paths') ? argv[argv.indexOf('--paths') + 1]!.split(',') : [];
/**
 * `--restrict rider_manager=DS-01;operations_admin=DS-01,WH-01` simulates an opt-in restriction in
 * the signed token only (no database write) so restricted Operations Admin / Rider Manager can be
 * scanned against real data.
 */
const restrictions = new Map<string, string[]>(
  (argv.includes('--restrict') ? argv[argv.indexOf('--restrict') + 1]!.split(';') : [])
    .map((pair) => pair.split('='))
    .filter((p): p is [string, string] => p.length === 2)
    .map(([role, stores]) => [role, stores.split(',')]),
);

/** Field names that carry a location reference. */
const LOCATION_FIELDS = new Set(['store', 'stores', 'storeid', 'storecode', 'storekey', 'storename', 'hub', 'hubid', 'hubkey', 'hubname', 'warehouse', 'warehousekey', 'warehouseid', 'warehousename', 'warehousecode', 'darkstore', 'darkstoreid', 'darkstorecode', 'darkstorename', 'currentlocationid', 'locationid', 'location', 'locationkey', 'offerhubkey', 'zone', 'zoneid', 'primarystoreid', 'assignedstores', 'site', 'siteid']);
/** camelCase, snake_case and kebab-case field names all normalise to the same key. A location
 * directory row identifies itself through `_id` / `id` / `code`, which therefore count too. */
const isLocationField = (field: string) => {
  const k = field.toLowerCase().replace(/[^a-z]/g, '');
  return LOCATION_FIELDS.has(k) || k === 'id' || k === 'code';
};

function scopeLocations(scope: AdminScope, all: CanonicalLocation[]): Set<string> {
  const keys = [...scope.warehouseKeys, ...scope.storeIds].map(toScopeKey);
  const mine = all.filter((l) => keys.includes(toScopeKey(l.key)) || keys.includes(toScopeKey(l.code)) || keys.includes(toScopeKey(l.id)) || keys.includes(toScopeKey(l.name)));
  return new Set(mine.map((l) => l.id));
}

/** identifier (normalised) → location label, for every location outside the caller's scope. */
function foreignIndex(all: CanonicalLocation[], mine: Set<string>, scope: AdminScope): Map<string, string> {
  const ownKeys = new Set([...scope.warehouseKeys, ...scope.storeIds].map(toScopeKey));
  const ownIdentifiers = new Set<string>();
  for (const l of all) if (mine.has(l.id)) for (const v of [l.id, l.key, l.code, l.name]) ownIdentifiers.add(toScopeKey(v));
  const out = new Map<string, string>();
  // Only locations of the caller's own class: a dark store row naming its parent warehouse is an
  // association, not a leak.
  // ...and only classes the caller actually holds keys for: a store-only restriction still shows the
  // warehouse that supplies its store.
  const types = new Set(scope.types.filter((t) => (t === 'warehouse' ? scope.warehouseKeys : scope.storeIds).length > 0));
  for (const l of all) {
    if (mine.has(l.id)) continue;
    if (types.size && !types.has(l.type)) continue;
    for (const v of [l.id, l.key, l.code, l.name]) {
      const k = toScopeKey(v);
      // Never flag a value that is also one of the caller's own identifiers (shared names/codes).
      if (k && k.length >= 3 && !ownKeys.has(k) && !ownIdentifiers.has(k)) out.set(k, `${l.type}:${l.code || l.key} (${l.name})`);
    }
  }
  return out;
}

/** Identifiers (normalised) of the caller's own locations plus the warehouses supplying its stores. */
function ownIndex(all: CanonicalLocation[], owned: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const l of all) if (owned.has(l.id)) for (const v of [l.id, l.key, l.code, l.name]) if (toScopeKey(v)) out.add(toScopeKey(v));
  return out;
}

/**
 * Rule 1: a record that names one of the caller's own locations in any location field belongs to
 * the caller (a goods request addressed to my warehouse may name the requesting store). Only
 * records with no such reference can leak.
 */
function scan(node: unknown, foreign: Map<string, string>, hits: Hit[], field = '', own: Set<string> = new Set()): void {
  if (hits.length >= 5) return;
  if (Array.isArray(node)) {
    node.forEach((n) => scan(n, foreign, hits, field, own));
    return;
  }
  if (node && typeof node === 'object') {
    const entries = Object.entries(node as Record<string, unknown>);
    const ownedRecord = entries.some(([k, v]) => (typeof v === 'string' || typeof v === 'number') && isLocationField(k) && own.has(toScopeKey(String(v))));
    for (const [k, v] of entries) {
      if (ownedRecord && (typeof v === 'string' || typeof v === 'number')) continue;
      scan(v, foreign, hits, k, own);
    }
    return;
  }
  if ((typeof node === 'string' || typeof node === 'number') && isLocationField(field)) {
    const label = foreign.get(toScopeKey(String(node)));
    if (label) hits.push({ field, value: String(node), location: label });
  }
}

function countRecords(body: any): number {
  const d = body?.data ?? body;
  if (Array.isArray(d)) return d.length;
  if (d && typeof d === 'object') {
    for (const k of ['items', 'list', 'rows', 'data', 'orders', 'results']) if (Array.isArray(d[k])) return d[k].length;
  }
  return 0;
}

async function tokenFor(email: string, simulate?: string[]): Promise<{ token: string; role: string; scope: AdminScope } | null> {
  const user = (await DashboardLoginUser.findOne({ email }).lean()) as any;
  if (!user) return null;
  const role = String(user.role || '').toLowerCase().trim();
  const assignedStores = simulate ?? user.assignedStores ?? [];
  const primaryStoreId = simulate ? simulate[0]! : user.primaryStoreId || assignedStores[0] || '';
  const hubKey = simulate ? '' : user.hubKey || '';
  const scope = await buildScopeForUser({ role, assignedStores, primaryStoreId, hubKey, restrictToAssignment: Boolean(simulate) || Boolean(user.restrictToAssignment) });
  const token = jwt.sign(
    {
      id: String(user._id), userId: String(user._id), email: user.email, role, name: user.name || '',
      roleId: null, customRoleId: user.customRoleId ? String(user.customRoleId) : null,
      permissions: [], assignedStores, primaryStoreId, hubKey, scope,
    },
    getAdminJwtSecret(),
    { expiresIn: '15m' },
  );
  return { token, role, scope };
}

async function main(): Promise<void> {
  await connectDB();
  const app = createApp();
  const map = JSON.parse(readFileSync(resolve(__dirname, '../rbac-endpoint-map.json'), 'utf8')) as Endpoint[];
  const all = await listLocations();
  const roles = (onlyRoles ?? ['warehouse_manager', 'dark_store_manager', 'stall_manager']);
  const rows: Row[] = [];
  // Super Admin baseline for the aggregate comparison (rule: a scoped caller must not get the
  // network-wide numbers).
  const superAuth = await tokenFor(`rbac.super-admin@${DOMAIN}`);
  const globalCache = new Map<string, string>();
  const globalBody = async (p: string) => {
    if (!superAuth) return null;
    if (!globalCache.has(p)) {
      const r = await request(app).get(p).set('Authorization', `Bearer ${superAuth.token}`);
      globalCache.set(p, r.status === 200 && hasData(r.body) ? stable(r.body) : '');
    }
    return globalCache.get(p) || null;
  };

  for (const roleKey of roles) {
    const email = `rbac.${roleKey.replace(/_/g, '-')}@${DOMAIN}`;
    const auth = await tokenFor(email, restrictions.get(roleKey));
    if (!auth) {
      console.log(`\n${roleKey}: no seeded account (${email}) — skipped`);
      continue;
    }
    const mine = scopeLocations(auth.scope, all);
    // Rule 2: warehouses that supply the caller's stores are readable (goods catalogue, parent link).
    const storeIds = all.filter((l) => mine.has(l.id) && l.type === 'darkstore').map((l) => l.id);
    const supplying = (await DarkStore.find({ _id: { $in: storeIds } }).select('warehouseId').lean()) as Array<{ warehouseId?: unknown }>;
    const owned = new Set([...mine, ...supplying.map((s) => String(s.warehouseId ?? '')).filter(Boolean)]);
    const foreign = foreignIndex(all, owned, auth.scope);
    const own = ownIndex(all, owned);
    console.log(`\n${roleKey}  scope=${JSON.stringify({ wh: auth.scope.warehouseKeys, ds: auth.scope.storeIds })}  foreign identifiers=${foreign.size}`);

    const endpoints = map
      .filter((e) => e.method === 'GET' && e.status === 'enforced' && (e.roles ?? []).includes(roleKey) && !e.path.includes(':'))
      // Placeholder segments from the static map (`/x`, `${qs}`) are not real list endpoints.
      .filter((e) => !/\/x(\/|$)|x$|\$\{/.test(e.path))
      .map((e) => e.path);
    for (const p of [...new Set([...endpoints, ...extraPaths])]) {
      let res;
      try {
        res = await request(app).get(p).set('Authorization', `Bearer ${auth.token}`);
      } catch (err) {
        rows.push({ role: roleKey, path: p, status: 0, verdict: 'error', hits: [], records: 0, code: (err as Error).message });
        continue;
      }
      const code = res.body?.error?.appCode ?? res.body?.error?.code;
      const hits: Hit[] = [];
      let verdict: Row['verdict'];
      if (res.status === 403) verdict = 'blocked';
      else if (res.status >= 400) verdict = 'error';
      else {
        scan(res.body, foreign, hits, '', own);
        verdict = hits.length ? 'leak' : countRecords(res.body) === 0 && !hasData(res.body) ? 'empty' : 'clean';
        if (verdict !== 'leak' && verdict !== 'empty') {
          const global = await globalBody(p);
          if (global && global === stable(res.body)) verdict = 'same-as-global';
        }
      }
      rows.push({ role: roleKey, path: p, status: res.status, code: code == null ? undefined : String(code), verdict, hits, records: countRecords(res.body) });
      if (verdict === 'leak') console.log(`  LEAK  ${p}  ${hits.map((h) => `${h.field}=${h.value} → ${h.location}`).join('; ')}`);
      if (verdict === 'same-as-global') console.log(`  SAME-AS-GLOBAL  ${p}`);
    }
    const mineRows = rows.filter((r) => r.role === roleKey);
    const tally = (v: Row['verdict']) => mineRows.filter((r) => r.verdict === v).length;
    console.log(`  ${mineRows.length} endpoints: ${tally('clean')} clean, ${tally('empty')} empty, ${tally('leak')} LEAK, ${tally('same-as-global')} same-as-global, ${tally('blocked')} blocked, ${tally('error')} error`);
  }

  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 2));
  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
