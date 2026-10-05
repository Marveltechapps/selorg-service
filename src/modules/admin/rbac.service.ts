import mongoose from 'mongoose';
import { Role } from './role.model';
import { DashboardLoginUser } from './admin-login.model';
import { AdminDirectoryUser } from './admin-directory.model';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { recordAuditLog } from '../../services/audit.service';
import {
  RBAC_ACTIONS,
  RBAC_MODULES,
  ROLE_DEFINITIONS,
  ROLE_KEYS,
  canonicalRoleKey,
  defaultPermissionsFor,
  isRbacPermission,
  roleDefinition,
  type RoleKey,
} from '../../config/rbac';

const CACHE_TTL_MS = 30_000;

const cache = new Map<RoleKey, string[]>();
let loadedAt = 0;
let inflight: Promise<void> | null = null;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Stored grants a role may actually use: valid `<module>.<action>` strings, and `*` for Super Admin only. */
function usableGrants(key: RoleKey, permissions: string[] | undefined): string[] {
  return (permissions || []).filter((p) => isRbacPermission(p) && (p !== '*' || key === 'super_admin'));
}

/** Reloads every system role's grants from the database. */
export async function refreshRolePermissions(): Promise<void> {
  const docs = await Role.find({ systemKey: { $in: ROLE_KEYS as readonly string[] } })
    .select('systemKey permissions')
    .lean();
  cache.clear();
  for (const doc of docs) {
    const key = canonicalRoleKey(doc.systemKey);
    if (!key) continue;
    cache.set(key, usableGrants(key, doc.permissions));
  }
  loadedAt = Date.now();
}

function refreshInBackground(): void {
  if (inflight || Date.now() - loadedAt < CACHE_TTL_MS) return;
  inflight = refreshRolePermissions()
    .catch((err) => logger.warn('RBAC role refresh failed; using last known grants', { error: (err as Error).message }))
    .finally(() => {
      inflight = null;
    });
}

/**
 * Effective permissions for a role key. Super Admin is always unrestricted. Other system roles
 * read their persisted grants (refreshed every 30s) and fall back to the registry defaults
 * until the database has been read once.
 */
export function getRolePermissions(key: RoleKey): string[] {
  if (key === 'super_admin') return ['*'];
  refreshInBackground();
  return cache.get(key) ?? defaultPermissionsFor(key);
}

/**
 * Permissions for an authenticated dashboard identity. Known roles always resolve through the
 * role registry so a stale token cannot keep grants that were revoked; unknown roles keep the
 * token's own list (custom roles created before this registry existed).
 */
export function resolvePermissionsForRole(rawRole: string | null | undefined, tokenPermissions: string[]): string[] {
  const key = canonicalRoleKey(rawRole);
  if (key) return getRolePermissions(key);
  return (tokenPermissions || []).filter((p) => p !== '*' && isRbacPermission(p));
}

export interface LiveAccount {
  role: string;
  active: boolean;
}

const ACCOUNT_TTL_MS = 10_000;
const accountCache = new Map<string, { at: number; value: LiveAccount | null }>();

/**
 * Current role and status of a dashboard login, read from the database (cached for 10s and
 * cleared on every user/role write in this process). `null` means the login no longer exists;
 * `undefined` means it could not be checked (no DB connection, non-ObjectId test identities).
 */
export async function getLiveAccount(userId: string | undefined): Promise<LiveAccount | null | undefined> {
  if (!userId || !mongoose.isValidObjectId(userId) || mongoose.connection.readyState !== 1) return undefined;
  const hit = accountCache.get(userId);
  if (hit && Date.now() - hit.at < ACCOUNT_TTL_MS) return hit.value;

  const login = await DashboardLoginUser.findById(userId).select('email role').lean();
  let value: LiveAccount | null = null;
  if (login) {
    const directory = await AdminDirectoryUser.findOne({ email: String(login.email).toLowerCase() }).select('status').lean();
    value = { role: String(login.role || ''), active: !directory || directory.status === 'active' };
  }
  accountCache.set(userId, { at: Date.now(), value });
  return value;
}

export function invalidateLiveAccounts(): void {
  accountCache.clear();
}

/** Same role for authorization purposes (aliases such as `admin`/`operations_admin` match). */
export function sameRole(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (r: string | null | undefined) => canonicalRoleKey(r) ?? String(r ?? '').toLowerCase().trim();
  return norm(a) === norm(b);
}

/**
 * Makes sure each of the nine roles has a `Role` document. Existing documents are linked by
 * name and keep any grants already saved in the new format; legacy permission names are
 * replaced with the registry defaults because nothing evaluates them any more.
 */
export async function ensureSystemRoles(): Promise<void> {
  for (const def of ROLE_DEFINITIONS) {
    const defaults = defaultPermissionsFor(def.key);
    let doc = await Role.findOne({ systemKey: def.key });
    if (!doc) doc = await Role.findOne({ name: new RegExp(`^${escapeRegex(def.name)}$`, 'i') });
    if (!doc) {
      await Role.create({
        name: def.name,
        systemKey: def.key,
        description: def.description,
        roleType: 'system',
        permissions: defaults,
        accessScope: def.scope === 'global' ? 'global' : 'store',
        isActive: true,
      });
      continue;
    }
    const stored = doc.permissions || [];
    const saved = usableGrants(def.key, stored);
    doc.systemKey = def.key;
    doc.roleType = 'system';
    if (!doc.description) doc.description = def.description;
    if (def.key === 'super_admin') doc.permissions = ['*'];
    else if (stored.includes('*')) {
      logger.warn('RBAC: removed full-access grant from a non-Super-Admin system role', { role: def.key });
      doc.permissions = defaults;
      await recordAuditLog({
        module: 'admin',
        action: 'role_permissions_repair',
        entityType: 'Role',
        entityId: def.key,
        severity: 'critical',
        details: { reason: 'full-access grant on a non-Super-Admin role', previousCount: stored.length, newCount: defaults.length },
      }).catch(() => undefined);
    } else if (saved.length === 0) doc.permissions = defaults;
    await doc.save();
  }
  await refreshRolePermissions();
}

export function getRbacCatalog() {
  return {
    actions: RBAC_ACTIONS,
    modules: RBAC_MODULES,
    roles: ROLE_DEFINITIONS.map(({ key, name, description, scope }) => ({ key, name, description, scope })),
  };
}

async function countUsersByRole(): Promise<Map<RoleKey, number>> {
  const rows = await DashboardLoginUser.aggregate<{ _id: string; n: number }>([
    { $group: { _id: { $toLower: { $ifNull: ['$role', ''] } }, n: { $sum: 1 } } },
  ]);
  const counts = new Map<RoleKey, number>();
  for (const row of rows) {
    const key = canonicalRoleKey(row._id);
    if (key) counts.set(key, (counts.get(key) ?? 0) + row.n);
  }
  return counts;
}

export async function listRbacRoles() {
  await refreshRolePermissions();
  const [docs, counts] = await Promise.all([
    Role.find({ systemKey: { $in: ROLE_KEYS as readonly string[] } }).select('systemKey updatedAt').lean(),
    countUsersByRole(),
  ]);
  const updated = new Map(docs.map((d) => [d.systemKey, d.updatedAt]));
  return ROLE_DEFINITIONS.map((def) => ({
    key: def.key,
    name: def.name,
    description: def.description,
    scope: def.scope,
    editable: def.key !== 'super_admin',
    userCount: counts.get(def.key) ?? 0,
    permissions: getRolePermissions(def.key),
    defaults: defaultPermissionsFor(def.key),
    updatedAt: updated.get(def.key) ?? null,
  }));
}

export interface RoleEditActor {
  userId?: string;
  ipAddress?: string;
  userAgent?: string;
}

export async function updateRolePermissions(rawKey: string, permissions: unknown, actor: RoleEditActor = {}) {
  const key = canonicalRoleKey(rawKey);
  if (!key) throw AppError.notFound('Role');
  if (key === 'super_admin') throw AppError.forbidden('Super Admin always has full access and cannot be edited', 'SYSTEM_ROLE_PROTECTED');
  if (!Array.isArray(permissions) || !permissions.every((p) => typeof p === 'string')) {
    throw AppError.badRequest('permissions must be an array of strings');
  }
  const next = [...new Set(permissions.map((p) => p.trim()))];
  const invalid = next.filter((p) => p === '*' || !isRbacPermission(p));
  if (invalid.length) throw AppError.badRequest(`Unknown permissions: ${invalid.slice(0, 5).join(', ')}`);

  const def = roleDefinition(key);
  const doc = await Role.findOne({ systemKey: key });
  const before = doc?.permissions ?? [];
  if (doc) {
    doc.permissions = next;
    await doc.save();
  } else {
    await Role.create({
      name: def.name,
      systemKey: key,
      description: def.description,
      roleType: 'system',
      permissions: next,
      accessScope: def.scope === 'global' ? 'global' : 'store',
      isActive: true,
    });
  }
  await refreshRolePermissions();
  await recordAuditLog({
    module: 'admin',
    action: 'role_permissions_update',
    entityType: 'Role',
    entityId: key,
    userId: actor.userId,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    severity: 'warning',
    details: {
      added: next.filter((p) => !before.includes(p)),
      removed: before.filter((p) => !next.includes(p)),
      previous: before,
      next,
    },
  }).catch(() => undefined);
  return (await listRbacRoles()).find((r) => r.key === key)!;
}

export async function resetRolePermissions(rawKey: string, actor: RoleEditActor = {}) {
  const key = canonicalRoleKey(rawKey);
  if (!key) throw AppError.notFound('Role');
  return updateRolePermissions(key, defaultPermissionsFor(key), actor);
}
