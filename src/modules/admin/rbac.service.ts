import { Role } from './role.model';
import { DashboardLoginUser } from './admin-login.model';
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

/** Reloads every system role's grants from the database. */
export async function refreshRolePermissions(): Promise<void> {
  const docs = await Role.find({ systemKey: { $in: ROLE_KEYS as readonly string[] } })
    .select('systemKey permissions')
    .lean();
  cache.clear();
  for (const doc of docs) {
    const key = canonicalRoleKey(doc.systemKey);
    if (!key) continue;
    cache.set(key, (doc.permissions || []).filter(isRbacPermission));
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
  return tokenPermissions;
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
    const saved = (doc.permissions || []).filter(isRbacPermission);
    doc.systemKey = def.key;
    doc.roleType = 'system';
    if (!doc.description) doc.description = def.description;
    if (def.key === 'super_admin') doc.permissions = ['*'];
    else if (saved.length === 0) doc.permissions = defaults;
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

export async function updateRolePermissions(rawKey: string, permissions: unknown, actorId?: string) {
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
    userId: actorId,
    details: {
      added: next.filter((p) => !before.includes(p)),
      removed: before.filter((p) => !next.includes(p)),
    },
  }).catch(() => undefined);
  return (await listRbacRoles()).find((r) => r.key === key)!;
}

export async function resetRolePermissions(rawKey: string, actorId?: string) {
  const key = canonicalRoleKey(rawKey);
  if (!key) throw AppError.notFound('Role');
  return updateRolePermissions(key, defaultPermissionsFor(key), actorId);
}
