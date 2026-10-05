/**
 * Live RBAC matrix against a running selorg-service, using the nine seeded role accounts
 * (`npm run seed:rbac-users`). Two parts:
 *
 *  1. Endpoint matrix — every dashboard endpoint from `rbac-endpoint-map.json` (generate it with
 *     `scripts/rbac-endpoint-map.ts --json rbac-endpoint-map.json`) is called as every role. A role
 *     the registry allows must not get 401 or `PERMISSION_DENIED`; every other role must get
 *     403 `PERMISSION_DENIED`. Ids are replaced by a non-existent ObjectId, and collection-level
 *     writes are only sent for roles that should be denied, so allowed calls never create data.
 *  2. Scenarios — no token, tampered token, spoofed role header, logout reuse, system-role and
 *     alias protection, and a real role change that must end the old session.
 *
 *   RBAC_TEST_PASSWORD='<seed password>' npx ts-node --transpile-only scripts/rbac-live-matrix.ts [--json out.json]
 */
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { ROLE_DEFINITIONS } from '../src/config/rbac';

interface Endpoint { method: string; path: string; status: string; modules?: string[]; action?: string; roles?: string[] }
interface Result { role: string; method: string; path: string; expected: 'allow' | 'deny'; status: number; code?: string; ok: boolean; note?: string }

const PORT = process.env.RBAC_PORT || '3333';
const HOSTS = [`http://127.0.0.1:${PORT}`];
const onlyRoles = process.argv.includes('--roles') ? process.argv[process.argv.indexOf('--roles') + 1]!.split(',') : null;
const skipScenarios = process.argv.includes('--no-scenarios');
const PASSWORD = process.env.RBAC_TEST_PASSWORD || '';
const DOMAIN = process.env.RBAC_TEST_EMAIL_DOMAIN || 'selorg.test';
const FAKE_ID = '0000000000000000000000ff';
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;

let hostIdx = -1;
const exhausted = new Map<string, number>();

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Rotates across loopback addresses (separate rate-limit keys) and waits out a 429. */
async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  for (;;) {
    const now = Date.now();
    hostIdx = HOSTS.findIndex((h) => (exhausted.get(h) ?? 0) <= now);
    const host = HOSTS[hostIdx];
    if (!host) {
      const wait = Math.min(...HOSTS.map((h) => exhausted.get(h) ?? now)) - now + 1000;
      console.log(`  rate limited; waiting ${Math.ceil(wait / 1000)}s for the window to reset`);
      await sleep(wait);
      continue;
    }
    const res = await fetch(`${host}${path}`, {
      method: method.toUpperCase(),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: method.toUpperCase() === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    if (res.status === 429) {
      const reset = Number(res.headers.get('ratelimit-reset') || 60);
      exhausted.set(HOSTS[hostIdx]!, Date.now() + reset * 1000);
      continue;
    }
    let data: any = null;
    try { data = await res.json(); } catch { /* non-JSON body */ }
    const code = data?.error?.appCode ?? data?.error?.code;
    return { status: res.status, data, code: code == null ? undefined : String(code) };
  }
}

async function login(roleKey: string): Promise<string> {
  const email = `rbac.${roleKey.replace(/_/g, '-')}@${DOMAIN}`;
  const res = await call('post', '/api/v1/admin/auth/login', undefined, { email, password: PASSWORD });
  const token = res.data?.data?.token;
  if (!token) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.data?.error ?? res.data)}`);
  return token;
}

function findAll(node: unknown, pred: (o: any) => boolean, out: any[] = []): any[] {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, pred, out));
  else if (node && typeof node === 'object') {
    if (pred(node)) out.push(node);
    Object.values(node).forEach((v) => findAll(v, pred, out));
  }
  return out;
}

const idOf = (o: any): string => String(o?.id ?? o?._id ?? '');

async function endpointMatrix(tokens: Map<string, string>): Promise<Result[]> {
  const map: Endpoint[] = JSON.parse(readFileSync(resolve(__dirname, '..', 'rbac-endpoint-map.json'), 'utf8'));
  const endpoints = map.filter((e) => e.status === 'enforced' && !e.path.includes('${') && !/\/admin\/auth\//.test(e.path));
  const results: Result[] = [];
  for (const def of ROLE_DEFINITIONS) {
    const token = tokens.get(def.key);
    if (!token) continue;
    let fails = 0;
    for (const ep of endpoints) {
      const path = ep.path.split('/').map((s) => (s === 'x' || s === 'xx' ? FAKE_ID : s)).join('/');
      const expected = ep.roles?.includes(def.key) ? 'allow' : 'deny';
      const hasId = path.includes(FAKE_ID);
      if (expected === 'allow' && ep.method !== 'GET' && !hasId) {
        results.push({ role: def.key, method: ep.method, path, expected, status: 0, ok: true, note: 'skipped: collection write for an allowed role' });
        continue;
      }
      const res = await call(ep.method, path, token);
      const denied = res.status === 403 && res.code === 'PERMISSION_DENIED';
      const ok = expected === 'deny' ? denied : !denied && res.status !== 401;
      if (!ok && fails === 0 && process.argv.includes('--debug')) console.log(`    body: ${JSON.stringify(res.data).slice(0, 400)}`);
      if (!ok && ++fails <= 12) console.log(`    FAIL ${ep.method} ${path} expected ${expected}, got ${res.status} ${res.code ?? ''} ${res.code ? '' : JSON.stringify(res.data?.error?.message ?? '').slice(0, 80)}`);
      results.push({ role: def.key, method: ep.method, path, expected, status: res.status, code: res.code, ok });
    }
    console.log(`  ${def.key.padEnd(20)} ${endpoints.length} endpoints, ${fails} mismatches`);
  }
  return results;
}

async function scenarios(tokens: Map<string, string>): Promise<Result[]> {
  const out: Result[] = [];
  const check = (role: string, method: string, path: string, expected: 'allow' | 'deny', status: number, code: string | undefined, ok: boolean, note: string) =>
    out.push({ role, method, path, expected, status, code, ok, note });

  const noToken = await call('get', '/api/v1/admin/orders');
  check('-', 'GET', '/api/v1/admin/orders', 'deny', noToken.status, noToken.code, noToken.status === 401, 'no token is 401');

  const fin = tokens.get('finance_admin')!;
  const [h, p, s] = fin.split('.');
  const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
  const forged = `${h}.${Buffer.from(JSON.stringify({ ...payload, role: 'super_admin', permissions: ['*'] })).toString('base64url')}.${s}`;
  const tampered = await call('get', '/api/v1/admin/rbac/roles', forged);
  check('finance_admin', 'GET', '/api/v1/admin/rbac/roles', 'deny', tampered.status, tampered.code, tampered.status === 401, 'token payload edited to super_admin keeps the old signature: 401');

  const spoof = await call('get', '/api/v1/admin/rbac/roles', fin, undefined, { 'X-User-Role': 'super_admin', 'X-Permissions': '*' });
  check('finance_admin', 'GET', '/api/v1/admin/rbac/roles', 'deny', spoof.status, spoof.code, spoof.status === 403, 'role/permission headers are ignored');

  const ownPayment = await call('get', '/api/v1/admin/finance/customer-payments', fin);
  check('finance_admin', 'GET', '/api/v1/admin/finance/customer-payments', 'allow', ownPayment.status, ownPayment.code, ownPayment.status === 200, 'finance reads payments');

  const throwaway = await login('customer_support');
  await call('post', '/api/v1/admin/auth/logout', throwaway);
  const reused = await call('get', '/api/v1/admin/support/tickets', throwaway);
  check('customer_support', 'GET', '/api/v1/admin/support/tickets', 'deny', reused.status, reused.code, reused.status === 401, 'token reused after logout');

  const sa = tokens.get('super_admin')!;
  const roles = await call('get', '/api/v1/admin/roles?limit=100', sa);
  const roleDocs = findAll(roles.data, (o) => typeof o.systemKey === 'string' && !!idOf(o));
  const roleId = (key: string) => idOf(roleDocs.find((r) => r.systemKey === key));
  const financeRoleId = roleId('finance_admin');
  const supportRoleId = roleId('customer_support');
  const superRoleId = roleId('super_admin');

  if (financeRoleId) {
    const edit = await call('put', `/api/v1/admin/roles/${financeRoleId}`, sa, { permissions: ['*'] });
    check('super_admin', 'PUT', '/api/v1/admin/roles/:financeRole', 'deny', edit.status, edit.code, edit.status === 403 && edit.code === 'SYSTEM_ROLE_PROTECTED', 'legacy roles API cannot rewrite a system role');
  } else check('super_admin', 'GET', '/api/v1/admin/roles', 'allow', roles.status, roles.code, false, 'system role documents not found');

  const alias = await call('post', '/api/v1/admin/roles', sa, { name: 'super admin', permissions: ['orders.view'] });
  check('super_admin', 'POST', '/api/v1/admin/roles', 'deny', alias.status, alias.code, alias.status === 409, 'custom role cannot take a built-in role name');

  const ops = tokens.get('operations_admin')!;
  const users = await call('get', `/api/v1/admin/users?search=${encodeURIComponent(`rbac.finance-admin@${DOMAIN}`)}`, sa);
  const financeUser = findAll(users.data, (o) => o.email === `rbac.finance-admin@${DOMAIN}` && !!idOf(o))[0];
  const financeUserId = idOf(financeUser);

  if (financeUserId && superRoleId) {
    const escalate = await call('put', `/api/v1/admin/users/${financeUserId}/role`, ops, { roleId: superRoleId });
    check('operations_admin', 'PUT', '/api/v1/admin/users/:id/role', 'deny', escalate.status, escalate.code, escalate.status === 403, 'Operations Admin cannot assign roles (or grant Super Admin)');
  }

  if (financeUserId && supportRoleId && financeRoleId) {
    const before = await login('finance_admin');
    const change = await call('put', `/api/v1/admin/users/${financeUserId}/role`, sa, { roleId: supportRoleId });
    check('super_admin', 'PUT', '/api/v1/admin/users/:id/role', 'allow', change.status, change.code, change.status === 200, 'Super Admin moves finance user to Customer Support');
    const stale = await call('get', '/api/v1/admin/finance/customer-payments', before);
    check('finance_admin', 'GET', '/api/v1/admin/finance/customer-payments', 'deny', stale.status, stale.code, stale.status === 401 && stale.code === 'AUTH_ROLE_CHANGED', 'old token ends after the role change');
    const fresh = await login('finance_admin');
    const me = await call('get', '/api/v1/admin/auth/me', fresh);
    const perms: string[] = me.data?.data?.permissions ?? me.data?.data?.user?.permissions ?? [];
    check('finance_admin', 'GET', '/api/v1/admin/auth/me', 'allow', me.status, me.code, perms.some((x) => x.startsWith('support.')) && !perms.some((x) => x.startsWith('payments.')), 'new sign-in carries Customer Support grants only');
    const nowDenied = await call('get', '/api/v1/admin/finance/customer-payments', fresh);
    check('finance_admin', 'GET', '/api/v1/admin/finance/customer-payments', 'deny', nowDenied.status, nowDenied.code, nowDenied.status === 403, 'reassigned user loses finance access');
    const revert = await call('put', `/api/v1/admin/users/${financeUserId}/role`, sa, { roleId: financeRoleId });
    check('super_admin', 'PUT', '/api/v1/admin/users/:id/role', 'allow', revert.status, revert.code, revert.status === 200, 'role restored to Finance Admin');
  } else {
    check('super_admin', 'GET', '/api/v1/admin/users', 'allow', users.status, users.code, false, 'finance test user or role ids not found; role-change scenario not run');
  }
  return out;
}

async function main(): Promise<void> {
  if (PASSWORD.length < 10) throw new Error('Set RBAC_TEST_PASSWORD to the password used by seed:rbac-users.');
  const tokens = new Map<string, string>();
  for (const def of ROLE_DEFINITIONS) {
    if (!onlyRoles || onlyRoles.includes(def.key) || (!skipScenarios && ['super_admin', 'operations_admin', 'finance_admin'].includes(def.key))) {
      tokens.set(def.key, await login(def.key));
    }
  }
  console.log(`Signed in as ${tokens.size} roles.\nEndpoint matrix:`);
  const matrix = await endpointMatrix(new Map([...tokens].filter(([k]) => !onlyRoles || onlyRoles.includes(k))));
  const scen = skipScenarios ? [] : (console.log('Scenarios:'), await scenarios(tokens));
  for (const r of scen) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.note} (${r.role} ${r.method} ${r.path} -> ${r.status}${r.code ? ` ${r.code}` : ''})`);

  const run = matrix.filter((r) => !r.note);
  const failed = [...run, ...scen].filter((r) => !r.ok);
  console.log(`\nMatrix: ${run.length} calls, ${run.filter((r) => r.ok).length} passed, ${run.filter((r) => !r.ok).length} failed, ${matrix.length - run.length} skipped (collection writes for allowed roles).`);
  console.log(`Scenarios: ${scen.length} run, ${scen.filter((r) => r.ok).length} passed.`);
  for (const f of failed.slice(0, 60)) console.log(`  FAIL ${f.role} ${f.method} ${f.path} expected ${f.expected}, got ${f.status} ${f.code ?? ''}`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ matrix, scenarios: scen }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
