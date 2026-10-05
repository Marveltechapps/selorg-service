/**
 * Extracts every API call the admin dashboard makes and resolves it through the live RBAC route
 * policy: owning modules, required action, and which of the nine roles may call it by default.
 *
 *   npx ts-node --transpile-only scripts/rbac-endpoint-map.ts [--json out.json]
 */
import fs from 'fs';
import path from 'path';
import { ROLE_DEFINITIONS, defaultPermissionsFor, hasAnyGrant, RBAC_MODULES } from '../src/config/rbac';
import { actionFor, matchPolicy } from '../src/config/rbac-routes';

const DASHBOARD_SRC = path.resolve(__dirname, '../../selorg-admin-dashboard/src');
const CALL = /\bapi\.(get|post|put|patch|delete)\s*(?:<[^>]*>)?\(\s*([`"'])(\/api\/v1\/[^`"']+)\2/g;
const FETCH = /fetch\(\s*`\$\{API_BASE\}(\/api\/v1\/[^`]+)`(?:[\s\S]{0,120}?method:\s*["'](\w+)["'])?/g;

interface Endpoint { method: string; path: string; files: Set<string> }

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) && !/\.mock\./.test(entry.name)) out.push(full);
  }
  return out;
}

function normalise(raw: string): string {
  return raw
    .split('?')[0]!
    .replace(/\$\{[^}]*\}/g, 'x')
    .replace(/\/+$/, '');
}

const endpoints = new Map<string, Endpoint>();
function add(method: string, rawPath: string, file: string) {
  const p = normalise(rawPath);
  if (!p.startsWith('/api/v1/')) return;
  const key = `${method.toUpperCase()} ${p}`;
  const e = endpoints.get(key) ?? { method: method.toUpperCase(), path: p, files: new Set<string>() };
  e.files.add(path.relative(DASHBOARD_SRC, file).replace(/\\/g, '/'));
  endpoints.set(key, e);
}

const CONST_DEF = /\bconst\s+([A-Za-z_]\w*)\s*=\s*([`"'])(\/api\/v1\/[^`"']*)\2/g;
const CONST_CALL = /\bapi\.(get|post|put|patch|delete)\s*(?:<[^>]*>)?\(\s*`\$\{([A-Za-z_]\w*)\}([^`]*)`/g;
const CONST_BARE = /\bapi\.(get|post|put|patch|delete)\s*(?:<[^>]*>)?\(\s*([A-Z_][A-Z0-9_]*)\s*[,)+]/g;

for (const file of walk(DASHBOARD_SRC)) {
  const src = fs.readFileSync(file, 'utf8');
  const consts = new Map<string, string>();
  for (const m of src.matchAll(CONST_DEF)) consts.set(m[1]!, m[3]!);
  for (const m of src.matchAll(CALL)) add(m[1]!, m[3]!, file);
  for (const m of src.matchAll(FETCH)) add(m[2] ?? 'GET', m[1]!, file);
  for (const m of src.matchAll(CONST_CALL)) {
    const base = consts.get(m[2]!);
    if (base) add(m[1]!, base + m[3]!, file);
  }
  for (const m of src.matchAll(CONST_BARE)) {
    const base = consts.get(m[2]!);
    if (base) add(m[1]!, base, file);
  }
}

const roleGrants = ROLE_DEFINITIONS.map((d) => ({ key: d.key, perms: defaultPermissionsFor(d.key) }));
const labels = new Map(RBAC_MODULES.map((m) => [m.id, m.label]));

const rows = [...endpoints.values()]
  .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
  .map((e) => {
    const rel = e.path.slice('/api/v1'.length);
    const hit = matchPolicy(rel);
    if (!hit) return { ...e, files: [...e.files], status: 'NO POLICY (router authenticates itself)', modules: [], action: '-', roles: [] as string[] };
    if (hit.policy.skip) return { ...e, files: [...e.files], status: 'skip (own auth)', modules: [], action: '-', roles: [] as string[] };
    if (hit.policy.anyAuthenticated) return { ...e, files: [...e.files], status: 'any signed-in user', modules: [], action: '-', roles: roleGrants.map((r) => r.key) };
    const modules = typeof hit.policy.modules === 'function' ? hit.policy.modules(hit.match) : hit.policy.modules ?? [];
    const action = actionFor(e.method, rel, hit.policy);
    const roles = roleGrants
      .filter(({ perms }) => {
        if (hasAnyGrant(perms, modules, action)) return true;
        if (action !== 'view' || !hit.policy.read) return false;
        return hit.policy.read === 'any' ? perms.length > 0 : hasAnyGrant(perms, hit.policy.read, 'view');
      })
      .map((r) => r.key);
    return { ...e, files: [...e.files], status: 'enforced', modules, action, roles };
  });

const jsonIdx = process.argv.indexOf('--json');
if (jsonIdx > -1) fs.writeFileSync(process.argv[jsonIdx + 1]!, JSON.stringify(rows, null, 2));

if (process.argv.includes('--gaps')) {
  // Mutations on modules a role can open but not act on: the UI must hide these for that role.
  for (const { key, perms } of roleGrants) {
    const gaps = rows.filter(
      (r) => r.status === 'enforced' && r.method !== 'GET' && !r.roles.includes(key) && hasAnyGrant(perms, r.modules, 'view'),
    );
    if (!gaps.length) continue;
    console.log(`\n## ${key}`);
    for (const g of gaps) console.log(`  ${g.method.padEnd(6)} ${g.path.padEnd(64)} needs ${g.action} on ${g.modules.join('|')}   [${g.files.join(', ')}]`);
  }
} else {
  for (const r of rows) {
    const mods = r.modules.map((m) => labels.get(m) ?? m).join(' | ');
    console.log(`${r.method.padEnd(6)} ${r.path.padEnd(70)} ${r.status === 'enforced' ? `${r.action.padEnd(8)} ${mods}  ->  ${r.roles.join(',')}` : r.status}`);
  }
}
console.error(`\n${rows.length} dashboard endpoints; ${rows.filter((r) => r.status === 'enforced').length} enforced by policy.`);
