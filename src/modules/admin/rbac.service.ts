import mongoose from 'mongoose';
import { z } from 'zod';
import { Role } from './role.model';
import { DashboardLoginUser } from './admin-login.model';
import { AdminDirectoryUser } from './admin-directory.model';
import { scopeFingerprint } from './admin-scope.service';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { recordAuditLog } from '../../services/audit.service';
import {
  LISTED_RBAC_MODULES,
  RBAC_ACTIONS,
  ROLE_DEFINITIONS,
  ROLE_KEYS,
  canonicalRoleKey,
  defaultPermissionsFor,
  hasGrant,
  isHiddenModuleGrant,
  isRbacPermission,
  isSupersededDefault,
  roleDefinition,
  type RbacAction,
  type RoleKey,
} from '../../config/rbac';

const CACHE_TTL_MS = 30_000;

/** System roles a custom role may be based on. Its location scope and login role come from the base. */
export const CUSTOM_ROLE_BASES = ROLE_KEYS.filter((k) => k !== 'super_admin' && k !== 'stall_manager') as [
  RoleKey,
  ...RoleKey[],
];

interface CustomRoleEntry {
  name: string;
  baseRole: RoleKey;
  permissions: string[];
}

const cache = new Map<RoleKey, string[]>();
const customCache = new Map<string, CustomRoleEntry>();
let loadedAt = 0;
let inflight: Promise<void> | null = null;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Stored grants a role may actually use: valid `<module>.<action>` strings, and `*` for Super Admin only. */
function usableGrants(key: RoleKey, permissions: string[] | undefined): string[] {
  return (permissions || []).filter((p) => isRbacPermission(p) && (p !== '*' || key === 'super_admin'));
}

function customBaseOf(doc: { roleType?: string; metadata?: Record<string, unknown> | null }): RoleKey | null {
  if (doc.roleType !== 'custom') return null;
  const base = canonicalRoleKey(typeof doc.metadata?.baseRole === 'string' ? doc.metadata.baseRole : null);
  return base && (CUSTOM_ROLE_BASES as readonly string[]).includes(base) ? base : null;
}

/** Reloads every system role's and active custom role's grants from the database. */
export async function refreshRolePermissions(): Promise<void> {
  const docs = await Role.find({
    $or: [
      { systemKey: { $in: ROLE_KEYS as readonly string[] } },
      { roleType: 'custom', isActive: true, 'metadata.baseRole': { $in: CUSTOM_ROLE_BASES as readonly string[] } },
    ],
  })
    .select('_id name systemKey roleType permissions metadata')
    .lean();
  cache.clear();
  customCache.clear();
  for (const doc of docs) {
    const key = canonicalRoleKey(doc.systemKey);
    if (key) {
      cache.set(key, usableGrants(key, doc.permissions));
      continue;
    }
    const base = customBaseOf(doc);
    if (base && doc._id) {
      customCache.set(String(doc._id), {
        name: doc.name,
        baseRole: base,
        permissions: (doc.permissions || []).filter((p) => p !== '*' && isRbacPermission(p)),
      });
    }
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

/** Grants of a custom role (refreshed every 30s). A deleted or unknown custom role grants nothing. */
export function getCustomRolePermissions(id: string): string[] {
  refreshInBackground();
  return customCache.get(String(id))?.permissions ?? [];
}

export function customRoleName(id: string | null | undefined): string | null {
  return id ? customCache.get(String(id))?.name ?? null : null;
}

/** Base system role of an active custom role, or null when the id is not one. */
export function customRoleBase(id: string | null | undefined): RoleKey | null {
  return id ? customCache.get(String(id))?.baseRole ?? null : null;
}

/**
 * Permissions for an authenticated dashboard identity. Known roles always resolve through the
 * role registry so a stale token cannot keep grants that were revoked; unknown roles keep the
 * token's own list (custom roles created before this registry existed).
 */
export function resolvePermissionsForRole(
  rawRole: string | null | undefined,
  tokenPermissions: string[],
  customRoleId?: string | null,
): string[] {
  if (customRoleId) return getCustomRolePermissions(customRoleId);
  const key = canonicalRoleKey(rawRole);
  if (key) return getRolePermissions(key);
  return (tokenPermissions || []).filter((p) => p !== '*' && isRbacPermission(p));
}

export interface LiveAccount {
  role: string;
  customRoleId: string;
  active: boolean;
  /** Fingerprint of the stored location assignment (see admin-scope.service scopeFingerprint). */
  scopeFp?: string;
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

  const login = await DashboardLoginUser.findById(userId)
    .select('email role customRoleId assignedStores primaryStoreId hubKey restrictToAssignment')
    .lean();
  let value: LiveAccount | null = null;
  if (login) {
    const directory = await AdminDirectoryUser.findOne({ email: String(login.email).toLowerCase() }).select('status').lean();
    value = {
      role: String(login.role || ''),
      customRoleId: login.customRoleId ? String(login.customRoleId) : '',
      active: !directory || directory.status === 'active',
      scopeFp: scopeFingerprint({
        assignedStores: login.assignedStores || [],
        primaryStoreId: login.primaryStoreId || login.assignedStores?.[0] || '',
        hubKey: login.hubKey || '',
        restrictToAssignment: Boolean((login as { restrictToAssignment?: boolean }).restrictToAssignment),
      }),
    };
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
    else if (isSupersededDefault(def.key, stored)) {
      doc.permissions = defaults;
      await recordAuditLog({
        module: 'admin',
        action: 'role_permissions_upgrade',
        entityType: 'Role',
        entityId: def.key,
        severity: 'warning',
        details: {
          reason: 'role still had the previous default grants',
          removed: stored.filter((p) => !defaults.includes(p)),
          added: defaults.filter((p) => !stored.includes(p)),
        },
      }).catch(() => undefined);
    }
    await doc.save();
  }
  await refreshRolePermissions();
}

export function getRbacCatalog() {
  return {
    actions: RBAC_ACTIONS,
    modules: LISTED_RBAC_MODULES,
    roles: ROLE_DEFINITIONS.map(({ key, name, description, scope }) => ({ key, name, description, scope })),
    customRoleBases: CUSTOM_ROLE_BASES,
  };
}

const NO_CUSTOM_ROLE = { $or: [{ customRoleId: { $exists: false } }, { customRoleId: null }] };

async function countUsersByRole(): Promise<Map<RoleKey, number>> {
  const rows = await DashboardLoginUser.aggregate<{ _id: string; n: number }>([
    { $match: NO_CUSTOM_ROLE },
    { $group: { _id: { $toLower: { $ifNull: ['$role', ''] } }, n: { $sum: 1 } } },
  ]);
  const counts = new Map<RoleKey, number>();
  for (const row of rows) {
    const key = canonicalRoleKey(row._id);
    if (key) counts.set(key, (counts.get(key) ?? 0) + row.n);
  }
  return counts;
}

async function countUsersByCustomRole(): Promise<Map<string, number>> {
  const rows = await DashboardLoginUser.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { customRoleId: { $ne: null } } },
    { $group: { _id: '$customRoleId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

export interface RbacRoleView {
  key: string;
  name: string;
  description: string;
  scope: string;
  editable: boolean;
  custom: boolean;
  baseRole: RoleKey | null;
  baseRoleName: string | null;
  userCount: number;
  permissions: string[];
  defaults: string[];
  createdAt: Date | null;
  updatedAt: Date | null;
}

export async function listRbacRoles(): Promise<RbacRoleView[]> {
  await refreshRolePermissions();
  const [docs, customDocs, counts, customCounts] = await Promise.all([
    Role.find({ systemKey: { $in: ROLE_KEYS as readonly string[] } }).select('systemKey updatedAt').lean(),
    Role.find({ roleType: 'custom', isActive: true, 'metadata.baseRole': { $in: CUSTOM_ROLE_BASES as readonly string[] } })
      .select('_id name description metadata roleType createdAt updatedAt')
      .sort({ createdAt: -1 })
      .lean(),
    countUsersByRole(),
    countUsersByCustomRole(),
  ]);
  const updated = new Map(docs.map((d) => [d.systemKey, d.updatedAt]));
  const custom: RbacRoleView[] = [];
  for (const doc of customDocs) {
    const base = customBaseOf(doc);
    if (!base) continue;
    const id = String(doc._id);
    const baseDef = roleDefinition(base);
    custom.push({
      key: id,
      name: doc.name,
      description: doc.description || '',
      scope: baseDef.scope,
      editable: true,
      custom: true,
      baseRole: base,
      baseRoleName: baseDef.name,
      userCount: customCounts.get(id) ?? 0,
      permissions: getCustomRolePermissions(id),
      defaults: getRolePermissions(base),
      createdAt: doc.createdAt ?? null,
      updatedAt: doc.updatedAt ?? null,
    });
  }
  const system: RbacRoleView[] = ROLE_DEFINITIONS.map((def) => ({
    key: def.key,
    name: def.name,
    description: def.description,
    scope: def.scope,
    editable: def.key !== 'super_admin',
    custom: false,
    baseRole: null,
    baseRoleName: null,
    userCount: counts.get(def.key) ?? 0,
    permissions: getRolePermissions(def.key),
    defaults: defaultPermissionsFor(def.key),
    createdAt: null,
    updatedAt: updated.get(def.key) ?? null,
  }));
  return [...system, ...custom];
}

export interface RoleEditActor {
  userId?: string;
  /** Effective grants of the editor; a role cannot be given access its editor does not hold. */
  permissions?: string[];
  ipAddress?: string;
  userAgent?: string;
}

function parsePermissionList(permissions: unknown): string[] {
  if (!Array.isArray(permissions) || !permissions.every((p) => typeof p === 'string')) {
    throw AppError.badRequest('permissions must be an array of strings');
  }
  const next = [...new Set(permissions.map((p) => p.trim()))];
  const invalid = next.filter((p) => p === '*' || !isRbacPermission(p));
  if (invalid.length) throw AppError.badRequest(`Unknown permissions: ${invalid.slice(0, 5).join(', ')}`);
  return next;
}

/** The Roles screen does not list hidden modules, so an edit keeps the role's existing grants on them. */
function keepHiddenGrants(next: string[], before: readonly string[]): string[] {
  return [...new Set([...next.filter((p) => !isHiddenModuleGrant(p)), ...before.filter(isHiddenModuleGrant)])];
}

/** Refuses grants the editor does not hold themselves (privilege escalation through role edits). */
function assertActorHolds(actor: RoleEditActor, grants: string[], before: readonly string[] = []): void {
  if (!actor.permissions || actor.permissions.includes('*')) return;
  const added = grants.filter((p) => !before.includes(p));
  const beyond = added.filter((p) => {
    const dot = p.lastIndexOf('.');
    const moduleId = p.slice(0, dot);
    const action = p.slice(dot + 1);
    if (action === '*') return !actor.permissions!.includes(p);
    return !hasGrant(actor.permissions, moduleId, action as RbacAction);
  });
  if (beyond.length) {
    throw AppError.forbidden(
      `You can only grant access you have yourself. Not allowed: ${beyond.slice(0, 5).join(', ')}`,
      'GRANT_EXCEEDS_OWN_ACCESS',
    );
  }
}

function isObjectId(value: string): boolean {
  return mongoose.isValidObjectId(value) && String(new mongoose.Types.ObjectId(value)) === value;
}

async function findCustomRole(id: string) {
  if (!isObjectId(id)) return null;
  const doc = await Role.findOne({ _id: id, roleType: 'custom', isActive: true });
  return doc && customBaseOf(doc) ? doc : null;
}

function viewFor(list: RbacRoleView[], key: string): RbacRoleView {
  const found = list.find((r) => r.key === key);
  if (!found) throw AppError.notFound('Role', key);
  return found;
}

export async function updateRolePermissions(rawKey: string, permissions: unknown, actor: RoleEditActor = {}) {
  const customDoc = await findCustomRole(rawKey);
  if (customDoc) return updateCustomRolePermissions(customDoc, parsePermissionList(permissions), actor);

  const key = canonicalRoleKey(rawKey);
  if (!key) throw AppError.notFound('Role');
  if (key === 'super_admin') throw AppError.forbidden('Super Admin always has full access and cannot be edited', 'SYSTEM_ROLE_PROTECTED');
  const def = roleDefinition(key);
  const doc = await Role.findOne({ systemKey: key });
  const before = doc?.permissions ?? [];
  const next = keepHiddenGrants(parsePermissionList(permissions), doc ? before : getRolePermissions(key));
  assertActorHolds(actor, next, before);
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
  return viewFor(await listRbacRoles(), key);
}

async function updateCustomRolePermissions(
  doc: NonNullable<Awaited<ReturnType<typeof findCustomRole>>>,
  submitted: string[],
  actor: RoleEditActor,
) {
  const before = [...(doc.permissions ?? [])];
  const next = keepHiddenGrants(submitted, before);
  assertActorHolds(actor, next, before);
  doc.permissions = next;
  await doc.save();
  invalidateLiveAccounts();
  await refreshRolePermissions();
  await recordAuditLog({
    module: 'admin',
    action: 'role_permissions_update',
    entityType: 'Role',
    entityId: String(doc._id),
    userId: actor.userId,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    severity: 'warning',
    details: {
      role: doc.name,
      custom: true,
      added: next.filter((p) => !before.includes(p)),
      removed: before.filter((p) => !next.includes(p)),
      previous: before,
      next,
    },
  }).catch(() => undefined);
  return viewFor(await listRbacRoles(), String(doc._id));
}

export async function resetRolePermissions(rawKey: string, actor: RoleEditActor = {}) {
  const customDoc = await findCustomRole(rawKey);
  if (customDoc) {
    const base = customBaseOf(customDoc)!;
    return updateCustomRolePermissions(customDoc, getRolePermissions(base), actor);
  }
  const key = canonicalRoleKey(rawKey);
  if (!key) throw AppError.notFound('Role');
  return updateRolePermissions(key, defaultPermissionsFor(key), actor);
}

const ROLE_NAME = /^[A-Za-z][A-Za-z0-9 &()/.-]*$/;

export const createCustomRoleSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(3, 'Role name must be at least 3 characters')
      .max(40, 'Role name must be at most 40 characters')
      .regex(ROLE_NAME, 'Use letters, numbers, spaces and & ( ) / . - only, starting with a letter')
      .transform((v) => v.replace(/\s+/g, ' ')),
    description: z.string().trim().max(200, 'Description must be at most 200 characters').optional().default(''),
    baseRole: z.enum(CUSTOM_ROLE_BASES, { errorMap: () => ({ message: 'Choose the role this one is based on' }) }),
    permissions: z.array(z.string().trim().min(1)).max(1000).optional(),
  })
  .strict();
export type CreateCustomRoleInput = z.infer<typeof createCustomRoleSchema>;

export async function createCustomRole(input: CreateCustomRoleInput, actor: RoleEditActor = {}): Promise<RbacRoleView> {
  if (canonicalRoleKey(input.name)) {
    throw AppError.conflict(`"${input.name}" is a built-in role name. Choose another name.`, 'ROLE_EXISTS');
  }
  const existing = await Role.findOne({ name: new RegExp(`^${escapeRegex(input.name)}$`, 'i') }).select('_id').lean();
  if (existing) throw AppError.conflict(`A role named "${input.name}" already exists.`, 'ROLE_EXISTS');

  const permissions = input.permissions ? parsePermissionList(input.permissions) : getRolePermissions(input.baseRole);
  if (permissions.length === 0) throw AppError.badRequest('Give the role at least one permission.');
  assertActorHolds(actor, permissions);

  const baseDef = roleDefinition(input.baseRole);
  let doc;
  try {
    doc = await Role.create({
      name: input.name,
      description: input.description,
      roleType: 'custom',
      permissions,
      accessScope: baseDef.scope === 'global' ? 'global' : 'store',
      isActive: true,
      createdBy: actor.userId && isObjectId(actor.userId) ? actor.userId : undefined,
      metadata: { baseRole: input.baseRole, source: 'rbac' },
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw AppError.conflict(`A role named "${input.name}" already exists.`, 'ROLE_EXISTS');
    }
    throw err;
  }
  await refreshRolePermissions();
  await recordAuditLog({
    module: 'admin',
    action: 'role_create',
    entityType: 'Role',
    entityId: String(doc._id),
    userId: actor.userId,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    severity: 'warning',
    details: {
      old: null,
      new: { name: doc.name, description: doc.description, baseRole: input.baseRole, permissions },
    },
  }).catch(() => undefined);
  return viewFor(await listRbacRoles(), String(doc._id));
}

export async function deleteCustomRole(rawKey: string, actor: RoleEditActor = {}): Promise<void> {
  if (canonicalRoleKey(rawKey)) {
    throw AppError.forbidden('Built-in roles cannot be deleted.', 'SYSTEM_ROLE_PROTECTED');
  }
  const doc = await findCustomRole(rawKey);
  if (!doc) throw AppError.notFound('Role', rawKey);
  const [logins, directory] = await Promise.all([
    DashboardLoginUser.countDocuments({ customRoleId: doc._id }),
    AdminDirectoryUser.countDocuments({ roleId: doc._id }),
  ]);
  const inUse = Math.max(logins, directory);
  if (inUse > 0) {
    throw AppError.conflict(
      `${inUse} user${inUse === 1 ? ' is' : 's are'} still assigned to "${doc.name}". Move them to another role first.`,
      'ROLE_IN_USE',
    );
  }
  const old = { name: doc.name, description: doc.description, baseRole: customBaseOf(doc), permissions: doc.permissions };
  await Role.deleteOne({ _id: doc._id });
  await refreshRolePermissions();
  await recordAuditLog({
    module: 'admin',
    action: 'role_delete',
    entityType: 'Role',
    entityId: String(doc._id),
    userId: actor.userId,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    severity: 'critical',
    details: { old, new: null },
  }).catch(() => undefined);
}

