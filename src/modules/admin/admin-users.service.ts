import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import * as repo from './admin.repository';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { cacheService } from '../../utils/cache';
import { AuditLogModel, recordAuditLog } from '../../services/audit.service';
import { locationsForKeys, toScopeKey } from '../locations/location-registry.service';
import { AdminDirectoryUser } from './admin-directory.model';
import { ContainerStall } from '../stall-managers/stall.model';
import { claimPublicId, ensurePublicIds } from '../../utils/publicUserId';
import {
  sendAdminUserOtpEmail,
  sendAdminUserCreatedEmail,
  sendAdminCreationConfirmationEmail,
  sendAdminPasswordResetEmail,
} from './admin-user-emails';
import { getDefaultPermissionsForRole } from '../../config/permissions';
import {
  LISTED_RBAC_MODULES,
  canonicalRoleKey,
  hasGrant,
  roleDefinition,
  type RoleKey,
  roleDefinitionFor,
  visibleModules,
  type RbacAction,
} from '../../config/rbac';
import { DashboardLoginUser } from './admin-login.model';
import { CUSTOM_ROLE_BASES, customRoleBase, invalidateLiveAccounts, resolvePermissionsForRole } from './rbac.service';
import { isOptionallyScopedRole, sameLocationKey } from './admin-scope.service';

/** A restriction with nothing to restrict to would lock the user out at sign-in. */
function assertRestrictionHasLocation(role: string | null | undefined, restrict: boolean | undefined, refs: Array<string | undefined>): void {
  if (!restrict || !isOptionallyScopedRole(role)) return;
  if (refs.some((r) => String(r ?? '').trim())) return;
  throw AppError.badRequest('Choose at least one store or warehouse to restrict this user to, or turn off "Restrict to assigned locations".');
}
import type { AdminScope } from '../../types/express';

const OTP_EXPIRY_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;

const DASHBOARD_ROLES = ['darkstore', 'production', 'merch', 'rider', 'finance', 'warehouse', 'admin', 'vendor', 'stall_manager'];

type RoleLike = { _id?: unknown; name?: string; roleType?: string; metadata?: Record<string, unknown> | null } | null | undefined;

/** Base system role of a custom role created on the Roles & Permissions page. */
function customBaseOf(role: RoleLike) {
  if (role?.roleType !== 'custom') return null;
  const base = canonicalRoleKey(typeof role.metadata?.baseRole === 'string' ? role.metadata.baseRole : null);
  return base && (CUSTOM_ROLE_BASES as readonly string[]).includes(base) ? base : null;
}

/** Login role for a Role document: custom roles sign in as their base role (scope, home page). */
function loginRoleFor(role: RoleLike, roleName?: string | null): string | null {
  const base = customBaseOf(role);
  if (base) return roleDefinition(base).loginRole;
  return getDashboardRole(roleName ?? role?.name);
}

function customRoleIdOf(role: RoleLike): mongoose.Types.ObjectId | null {
  return customBaseOf(role) && role?._id ? new mongoose.Types.ObjectId(String(role._id)) : null;
}

function getDashboardRole(roleName?: string | null): string | null {
  if (!roleName) return null;
  // The nine registry roles map exactly; the keyword fallbacks below only serve custom role names.
  const registered = roleDefinitionFor(roleName);
  if (registered) return registered.loginRole;
  const r = roleName.toLowerCase().trim();
  if (r === 'stall_manager' || r === 'stall manager' || r.includes('stall manager') || r.includes('container stall')) {
    return 'stall_manager';
  }
  if (DASHBOARD_ROLES.includes(r)) return r;
  if (r.includes('darkstore') || r.includes('dark store')) return 'darkstore';
  if (r.includes('warehouse')) return 'warehouse';
  if (r.includes('production')) return 'production';
  if (r.includes('merch')) return 'merch';
  if (r.includes('rider')) return 'rider';
  if (r.includes('finance')) return 'finance';
  if (r.includes('vendor')) return 'vendor';
  if (r.includes('admin')) return 'admin';
  return null;
}

function deriveAvatar(name?: string | null): string {
  return (
    (name || 'U')
      .split(' ')
      .map((n) => n[0])
      .filter(Boolean)
      .join('')
      .toUpperCase()
      .slice(0, 2) || 'U'
  );
}

function accessLevelFor(accessScope?: string): string {
  if (accessScope === 'global') return 'Full Access';
  if (accessScope === 'zone') return 'Zone Limited';
  return 'Store Limited';
}

async function invalidateUsersCache(): Promise<void> {
  invalidateLiveAccounts();
  await cacheService.delPattern('cache:/api/v1/admin/users*').catch(() => undefined);
}

/** Who is making a user-management change; used for authorization rules and the audit trail. */
export interface UserActor {
  userId?: string;
  email?: string;
  permissions?: string[];
  ipAddress?: string;
  userAgent?: string;
}

function auditActor(actor?: UserActor) {
  return { userId: actor?.userId, ipAddress: actor?.ipAddress, userAgent: actor?.userAgent };
}

function isSuperAdminRole(roleName?: string | null): boolean {
  return canonicalRoleKey(roleName) === 'super_admin';
}

/** Super Admin accounts can only be granted, changed or removed by a Super Admin. */
function assertMayTouchSuperAdmin(actor: UserActor | undefined, ...roleNames: (string | null | undefined)[]): void {
  if (!actor) return;
  if (roleNames.some(isSuperAdminRole) && !actor.permissions?.includes('*')) {
    throw AppError.forbidden('Only a Super Admin can assign, change or remove a Super Admin account.', 'SUPER_ADMIN_PROTECTED');
  }
}

/** Refuses a change that would leave the dashboard without an active Super Admin. */
async function assertNotLastSuperAdmin(email: string): Promise<void> {
  const others = await DashboardLoginUser.find({ email: { $ne: email.toLowerCase() }, role: { $regex: /^super[ _-]?admin$/i } })
    .select('email')
    .lean();
  if (others.length === 0) throw lastSuperAdminError();
  const inactive = await AdminDirectoryUser.countDocuments({
    email: { $in: others.map((o) => String(o.email).toLowerCase()) },
    status: { $ne: 'active' },
  });
  if (others.length - inactive <= 0) throw lastSuperAdminError();
}

function lastSuperAdminError(): AppError {
  return AppError.conflict('At least one active Super Admin must remain.', 'LAST_SUPER_ADMIN');
}

/**
 * Copies the directory user's role and location onto their dashboard login. A role change must
 * reach the login row — that is what the JWT and every request's permission check read.
 */
async function syncDashboardLogin(user: {
  email: string;
  name?: string;
  role?: string;
  roleId?: unknown;
  assignedStores?: string[];
  primaryStoreId?: string;
  restrictToAssignment?: boolean;
}): Promise<void> {
  const roleDoc = user.roleId ? await repo.findRoleByIdRaw(String(user.roleId)) : null;
  const dashboardRole = loginRoleFor(roleDoc, user.role);
  if (!dashboardRole) return;
  await repo.upsertDashboardLogin(
    user.email,
    {
      name: user.name,
      role: dashboardRole,
      customRoleId: customRoleIdOf(roleDoc),
      assignedStores: user.assignedStores || [],
      primaryStoreId: user.primaryStoreId || '',
      hubKey: user.primaryStoreId || user.assignedStores?.[0] || '',
      restrictToAssignment: Boolean(user.restrictToAssignment),
    },
    { upsert: false },
  );
  // Scope lives in the token; the next request of an open session sees the new fingerprint.
  // The open socket would keep the old room membership until it dropped, so close it now.
  invalidateLiveAccounts();
  const { disconnectDashboardEmail } = await import('../../services/admin-realtime');
  await disconnectDashboardEmail(user.email);
}

/** A user with a dashboard login cannot be moved to a role that has no dashboard access. */
async function assertRoleKeepsDashboardAccess(email: string, roleName?: string | null, roleDoc?: RoleLike): Promise<void> {
  if (loginRoleFor(roleDoc, roleName)) return;
  if (await repo.findDashboardLoginByEmail(email.toLowerCase())) {
    throw AppError.badRequest(`The role "${roleName || 'none'}" has no dashboard access. Choose a dashboard role or delete the user instead.`);
  }
}

function generateTempPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#';
  const randomBytes = crypto.randomBytes(12);
  let plain = '';
  for (let i = 0; i < 12; i++) plain += chars[randomBytes[i] % chars.length];
  return `${plain}A1`;
}

async function applyPasswordReset(
  user: Awaited<ReturnType<typeof repo.findDirectoryUserByIdRaw>>,
  plainPassword: string,
  sendEmail: boolean,
): Promise<void> {
  if (!user) return;
  const hashedPassword = await bcrypt.hash(plainPassword, 10);
  user.password = hashedPassword;
  await user.save();

  const dashboardRole = getDashboardRole(user.role);
  if (dashboardRole) {
    try {
      await repo.upsertDashboardLogin(user.email, { password: hashedPassword }, { upsert: false });
    } catch (err) {
      logger.warn('Failed to sync password reset to dashboard login', { email: user.email, error: (err as Error).message });
    }
  }

  if (sendEmail) {
    await sendAdminPasswordResetEmail({ to: user.email, name: user.name, temporaryPassword: plainPassword });
  }
}

function formatDirectoryUser(user: Record<string, any>, role?: Record<string, any> | null) {
  return {
    ...user,
    id: String(user._id),
    uniqueId: user.uniqueId || '',
    _id: undefined,
    password: undefined,
    roleName: role?.name,
    accessLevel: accessLevelFor(role?.accessScope),
    avatar: deriveAvatar(user.name),
  };
}

/**
 * The lookup Warehouse Users needs to link a staff record to a login: active warehouse accounts
 * inside the caller's warehouse scope, identity fields only. Callers without `users.view` get
 * this instead of the full directory.
 */
export async function getLinkableWarehouseUsers(scope: AdminScope | undefined, search?: string) {
  const users = await repo.findDirectoryUsers({ status: 'active', search });
  return users
    .filter((u) => canonicalRoleKey(u.role || (u.roleId as { name?: string } | null)?.name) === 'warehouse_manager')
    .filter((u) => {
      if (!scope || scope.mode === 'global') return true;
      const refs = [u.primaryStoreId, ...(u.assignedStores ?? [])].filter(Boolean).map(String);
      return refs.some((ref) => scope.warehouseKeys.some((key) => sameLocationKey(key, ref)));
    })
    .map((u) => ({ id: String(u._id), name: u.name, email: u.email, role: u.role }));
}

/** Actions that move money, remove data or approve on someone's behalf. */
const SENSITIVE_ACTIONS: ReadonlySet<RbacAction> = new Set<RbacAction>(['delete', 'approve', 'reject', 'refund', 'cancel', 'manage']);
const REVIEW_AFTER_DAYS = 30;

export interface UserAccessSummary {
  hasLogin: boolean;
  roleKey: string | null;
  permissions: string[];
  modules: string[];
  moduleCount: number;
  totalModules: number;
  sensitiveRights: number;
  scopeLabel: string;
  lastLogin: Date | null;
  reviewReason: string | null;
}

function sensitiveGrantCount(permissions: readonly string[]): number {
  let n = 0;
  for (const m of LISTED_RBAC_MODULES) for (const a of m.actions) if (SENSITIVE_ACTIONS.has(a) && hasGrant(permissions, m.id, a)) n += 1;
  return n;
}

/**
 * What each directory user can actually do, read from their dashboard login (the row the token
 * and every permission check use) rather than from the directory's legacy permission list.
 */
async function accessSummaries(users: Array<Record<string, any>>): Promise<Map<string, UserAccessSummary>> {
  const emails = users.map((u) => String(u.email || '').toLowerCase()).filter(Boolean);
  const logins = await DashboardLoginUser.find({ email: { $in: emails } })
    .select('email role customRoleId assignedStores primaryStoreId restrictToAssignment')
    .lean();
  const loginByEmail = new Map(logins.map((l) => [String(l.email).toLowerCase(), l]));

  // Sign-ins before lastLogin was recorded on the directory are still in the audit trail.
  const signIns = logins.length
    ? await AuditLogModel.aggregate<{ _id: mongoose.Types.ObjectId; at: Date }>([
        { $match: { module: 'auth', action: 'login_success', userId: { $in: logins.map((l) => l._id) } } },
        { $group: { _id: '$userId', at: { $max: '$createdAt' } } },
      ])
    : [];
  const signInByLogin = new Map(signIns.map((s) => [String(s._id), s.at]));

  const locationKeys = [...new Set(logins.flatMap((l) => [...(l.assignedStores || []), l.primaryStoreId || '']).filter(Boolean))];
  const known = await locationsForKeys(locationKeys);
  const locationName = (key: string) => known.find((l) => toScopeKey(l.key) === toScopeKey(key))?.name ?? key;

  const out = new Map<string, UserAccessSummary>();
  for (const user of users) {
    const login = loginByEmail.get(String(user.email || '').toLowerCase());
    const permissions = login
      ? resolvePermissionsForRole(login.role, [], login.customRoleId ? String(login.customRoleId) : null)
      : [];
    const modules = visibleModules(permissions).filter((id) => LISTED_RBAC_MODULES.some((m) => m.id === id));
    const roleKey = login ? customRoleBase(login.customRoleId ? String(login.customRoleId) : null) ?? canonicalRoleKey(login.role) : null;
    const stores = login ? [...new Set([...(login.assignedStores || []), login.primaryStoreId || ''].filter(Boolean))] : [];
    const confined = roleKey
      ? roleDefinition(roleKey).scope !== 'global' && !isOptionallyScopedRole(login?.role)
        ? true
        : Boolean((login as { restrictToAssignment?: boolean } | undefined)?.restrictToAssignment)
      : false;
    const scopeLabel = !login
      ? 'No dashboard login'
      : !confined
        ? 'All locations'
        : stores.length
          ? stores.map(locationName).join(', ')
          : roleKey === 'stall_manager' ? 'Assigned stall' : 'No location assigned';

    const recorded = user.lastLogin ? new Date(user.lastLogin) : null;
    const audited = login ? signInByLogin.get(String(login._id)) ?? null : null;
    const lastLogin = recorded && audited ? (recorded > audited ? recorded : audited) : recorded ?? audited;

    let reviewReason: string | null = null;
    if (user.status === 'active' && login) {
      if (!lastLogin) reviewReason = 'Never signed in';
      else if (Date.now() - lastLogin.getTime() > REVIEW_AFTER_DAYS * 86_400_000) reviewReason = `No sign-in for ${REVIEW_AFTER_DAYS}+ days`;
    }

    out.set(String(user._id), {
      hasLogin: Boolean(login),
      roleKey,
      permissions,
      modules,
      moduleCount: modules.length,
      totalModules: LISTED_RBAC_MODULES.length,
      sensitiveRights: sensitiveGrantCount(permissions),
      scopeLabel,
      lastLogin,
      reviewReason,
    });
  }
  return out;
}

function withAccess(user: Record<string, any>, access: UserAccessSummary | undefined) {
  const formatted = formatDirectoryUser(user, user.roleId);
  if (!access) return formatted;
  const { permissions: _permissions, modules: _modules, ...summary } = access;
  // Older accounts carry only a raw login role ("super_admin", "darkstore"); show its registry name.
  const roleName = formatted.roleName || (access.roleKey ? roleDefinition(access.roleKey as RoleKey).name : undefined);
  return { ...formatted, ...summary, roleName, lastLogin: access.lastLogin };
}

function displayNameFromEmail(email: string): string {
  const local = email.split('@')[0] || email;
  return local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim() || email;
}

let linkingLogins: Promise<void> | null = null;

/**
 * Sign-in rows that predate the directory (seeded accounts) can still sign in but had no
 * directory record, so nobody could see, deactivate or reset them. Give each one a record.
 */
function linkUnlistedLogins(): Promise<void> {
  if (linkingLogins) return linkingLogins;
  linkingLogins = (async () => {
    const [logins, listed] = await Promise.all([
      DashboardLoginUser.find({ email: { $type: 'string', $ne: '' } })
        .select('email password name role assignedStores primaryStoreId restrictToAssignment customRoleId createdAt')
        .lean(),
      AdminDirectoryUser.find({}).select('email').lean(),
    ]);
    const known = new Set(listed.map((d) => String(d.email).toLowerCase().trim()));
    for (const login of logins) {
      const email = String(login.email).toLowerCase().trim();
      if (known.has(email) || !login.password) continue;
      const roleKey = canonicalRoleKey(login.role);
      if (!roleKey && !login.customRoleId) continue;
      try {
        const created = await AdminDirectoryUser.create({
          email,
          password: login.password,
          name: login.name?.trim() || displayNameFromEmail(email),
          role: login.role,
          permissions: roleKey ? getDefaultPermissionsForRole(roleKey) : [],
          status: 'active',
          emailVerified: true,
          assignedStores: login.assignedStores || [],
          primaryStoreId: login.primaryStoreId || '',
          restrictToAssignment: Boolean(login.restrictToAssignment),
          startDate: login.createdAt,
          notes: 'Existing sign-in account added to the directory',
        });
        await claimPublicId(AdminDirectoryUser, created._id, 'USR');
        known.add(email);
        logger.info('Linked unlisted dashboard login to the directory', { email });
      } catch (err) {
        logger.warn('Could not link dashboard login to the directory', { email, error: (err as Error).message });
      }
    }
  })().finally(() => {
    linkingLogins = null;
  });
  return linkingLogins;
}

export async function getUsers(filter: repo.AdminDirectoryFilter) {
  await linkUnlistedLogins().catch((err) => logger.warn('Login linking failed', { error: (err as Error).message }));
  const users = await repo.findDirectoryUsers(filter);
  await ensurePublicIds(AdminDirectoryUser, users, () => 'USR');
  const access = await accessSummaries(users as Array<Record<string, any>>);
  return users.map((u) => withAccess(u as Record<string, any>, access.get(String(u._id))));
}

export async function getUserById(id: string) {
  const user = await repo.findDirectoryUserById(id);
  if (!user) throw AppError.notFound('User', id);
  await ensurePublicIds(AdminDirectoryUser, [user], () => 'USR');
  const access = await accessSummaries([user as Record<string, any>]);
  return withAccess(user as Record<string, any>, access.get(String(user._id)));
}

/** Every module and action the user's role grants, for review and export. */
export async function getUserAccessList(id: string) {
  const user = await repo.findDirectoryUserById(id);
  if (!user) throw AppError.notFound('User', id);
  const access = (await accessSummaries([user as Record<string, any>])).get(String(user._id))!;
  const role = (user as any).roleId as { name?: string } | null;
  return {
    user: { id: String(user._id), uniqueId: user.uniqueId || '', name: user.name, email: user.email, role: role?.name || user.role || '' },
    scope: access.scopeLabel,
    generatedAt: new Date(),
    modules: LISTED_RBAC_MODULES.filter((m) => access.modules.includes(m.id)).map((m) => ({
      id: m.id,
      label: m.label,
      group: m.group,
      actions: m.actions.filter((a) => hasGrant(access.permissions, m.id, a)),
      sensitive: m.actions.filter((a) => SENSITIVE_ACTIONS.has(a) && hasGrant(access.permissions, m.id, a)),
    })),
  };
}

const ACTIVITY_LABELS: Record<string, string> = {
  login_success: 'Signed in',
  login_failure: 'Failed sign-in',
  logout: 'Signed out',
  login_otp_verified: 'Signed in with OTP',
  user_create: 'Created a user',
  user_update: 'Updated a user',
  user_delete: 'Deleted a user',
  role_assign: 'Changed a role',
  user_password_reset: 'Reset a password',
  role_permissions_update: 'Edited role permissions',
  profile_update: 'Updated own profile',
  password_change: 'Changed own password',
};

/** Wording when someone else did the action to this user's account. */
const ACCOUNT_EVENT_LABELS: Record<string, string> = {
  user_create: 'Account created',
  manager_create: 'Account created',
  user_update: 'Account updated',
  role_assign: 'Role changed',
  user_password_reset: 'Password reset by an admin',
};

/** Recent audit events done by the user, or done to their account. */
export async function getUserActivity(id: string, limit = 20) {
  const user = await repo.findDirectoryUserById(id);
  if (!user) throw AppError.notFound('User', id);
  const login = await DashboardLoginUser.findOne({ email: String(user.email).toLowerCase() }).select('_id').lean();
  const actorIds = [user._id, ...(login ? [login._id] : [])];
  const subjectIds = actorIds.map(String);
  const rows = await AuditLogModel.find({
    $or: [{ userId: { $in: actorIds } }, { entityId: { $in: subjectIds } }],
  })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 100))
    .select('module action entityType entityId userId severity details ipAddress createdAt')
    .lean<Array<Record<string, any>>>();
  return rows.map((r) => {
    const byUser = r.userId && subjectIds.includes(String(r.userId));
    const aboutThisUser = r.entityId && subjectIds.includes(String(r.entityId));
    const label =
      (aboutThisUser && ACCOUNT_EVENT_LABELS[r.action]) ||
      ACTIVITY_LABELS[r.action] ||
      String(r.action).replace(/_/g, ' ').replace(/^\w/, (c: string) => c.toUpperCase());
    const subject = typeof r.details?.email === 'string' ? r.details.email : r.entityId ? `${r.entityType || 'record'} ${r.entityId}` : '';
    return {
      id: String(r._id),
      action: r.action,
      label,
      module: r.module,
      entity: aboutThisUser || r.module === 'auth' ? '' : subject,
      direction: byUser && !aboutThisUser ? 'by' : 'on',
      severity: r.severity || 'info',
      ipAddress: r.ipAddress || '',
      at: r.createdAt,
    };
  });
}

export async function getCurrentUserProfile(userId?: string, email?: string) {
  let user: Awaited<ReturnType<typeof repo.findDirectoryUserById>> | null = null;
  if (userId && mongoose.Types.ObjectId.isValid(userId)) {
    user = (await repo.findDirectoryUserById(userId)) as any;
  }
  if (!user && email) {
    const raw = await repo.findDirectoryUserByEmail(email.toLowerCase());
    user = raw ? (raw.toObject() as any) : null;
  }
  if (!user) throw AppError.notFound('User');
  await ensurePublicIds(AdminDirectoryUser, [user as { _id: unknown; uniqueId?: string | null }], () => 'USR');

  let role: Record<string, any> | null = null;
  const roleIdValue = (user as any).roleId?.toString?.() || (user as any).roleId;
  if (roleIdValue && mongoose.Types.ObjectId.isValid(roleIdValue)) {
    role = await repo.findRoleById(roleIdValue);
  }
  return formatDirectoryUser(user as Record<string, any>, role);
}

export interface CreateUserInput {
  email: string;
  password: string;
  name: string;
  department?: string;
  roleId?: string;
  reportingManagerId?: string;
  location?: string[];
  twoFactorEnabled?: boolean;
  startDate?: string;
  notes?: string;
  assignedStores?: string[];
  primaryStoreId?: string;
  stallId?: string;
  emailVerifiedToken?: string;
  restrictToAssignment?: boolean;
}

function isRoleObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id;
}

/** Accept a Role document id or a dashboard role key such as `stall_manager`. */
async function resolveAssignedRole(roleId?: string): Promise<{
  role: Record<string, any> | null;
  roleObjectId: string | null;
  dashboardRole: string | null;
  displayName: string;
}> {
  const raw = roleId?.trim() || '';
  if (!raw) return { role: null, roleObjectId: null, dashboardRole: null, displayName: 'N/A' };

  if (isRoleObjectId(raw)) {
    const role = await repo.findRoleByIdRaw(raw);
    if (!role) throw AppError.notFound('Role', raw);
    const dashboardRole = loginRoleFor(role, role.name);
    return {
      role,
      roleObjectId: raw,
      dashboardRole,
      displayName: role.name || dashboardRole || raw,
    };
  }

  const dashboardRole = getDashboardRole(raw);
  if (!dashboardRole) throw AppError.badRequest('Unknown role');

  const registryName = roleDefinitionFor(raw)?.name;
  const nameCandidates = [...(registryName ? [registryName] : []), raw, dashboardRole, dashboardRole.replace(/_/g, ' ')];
  let role: Record<string, any> | null = null;
  for (const name of nameCandidates) {
    const found = await repo.findRoleByName(name);
    if (found) {
      role = found;
      break;
    }
  }

  const labels: Record<string, string> = { stall_manager: 'Stall Manager' };
  return {
    role,
    roleObjectId: role?._id ? String(role._id) : null,
    dashboardRole,
    displayName: role?.name || labels[dashboardRole] || dashboardRole,
  };
}

export async function createUser(input: CreateUserInput, createdByEmail?: string, actor?: UserActor) {
  const email = input.email.toLowerCase();
  const existing = await repo.findDirectoryUserByEmail(email);
  if (existing) throw AppError.conflict('User with this email already exists', 'USER_EXISTS');

  if (!input.emailVerifiedToken) {
    throw AppError.badRequest('Verify the code sent to the new user before creating the account.');
  }

  const assigned = await resolveAssignedRole(input.roleId);
  assertMayTouchSuperAdmin(actor, assigned.dashboardRole, assigned.role?.name);
  const locationRoles = new Set(['darkstore', 'stall_manager', 'warehouse']);
  const locationKey = (input.primaryStoreId || input.assignedStores?.[0] || '').trim();
  assertRestrictionHasLocation(assigned.dashboardRole, input.restrictToAssignment, [locationKey]);
  if (assigned.dashboardRole && locationRoles.has(assigned.dashboardRole) && !locationKey) {
    const place = assigned.dashboardRole === 'warehouse' ? 'warehouse' : 'dark store';
    throw AppError.badRequest(`Choose the ${place} this user will manage.`);
  }

  let stallAssignment: Record<string, string> | undefined;
  if (assigned.dashboardRole === 'stall_manager') {
    const stallId = input.stallId?.trim() || '';
    if (!stallId || !mongoose.Types.ObjectId.isValid(stallId)) {
      throw AppError.badRequest('Choose the container stall this stall manager will manage.');
    }
    const stall = await ContainerStall.findById(stallId);
    if (!stall) throw AppError.notFound('Container stall', stallId);
    if ((stall.darkStoreCode || '').trim().toLowerCase() !== locationKey.toLowerCase()) {
      throw AppError.badRequest('That container stall is not in the chosen dark store.');
    }
    if (stall.status !== 'active') {
      throw AppError.badRequest('Activate the container stall before assigning a manager.');
    }
    if (stall.managerUserId) {
      const current = await AdminDirectoryUser.findById(stall.managerUserId).select('status name');
      if (current && current.status === 'active') {
        throw AppError.conflict(`${current.name} is already the active manager of this stall`, 'STALL_HAS_MANAGER');
      }
    }
    stallAssignment = {
      stallId: String(stall._id),
      stallCode: stall.code,
      stallName: stall.name,
      darkStoreId: String(stall.darkStoreId),
      darkStoreCode: stall.darkStoreCode,
      darkStoreName: stall.darkStoreName,
      areaName: stall.areaName,
      phone: '',
    };
  }
  const verification = await repo.findVerifiedUnconsumedVerification(email, input.emailVerifiedToken);
  if (!verification) {
    throw AppError.badRequest('Email verification is invalid or expired. Please verify the email again.');
  }
  verification.consumedAt = new Date();
  await verification.save();
  const role = assigned.role;
  const dashboardRole = assigned.dashboardRole;

  const hashedPassword = await bcrypt.hash(input.password, 10);
  const created = await repo.createDirectoryUser({
    email,
    password: hashedPassword,
    name: input.name,
    department: input.department || '',
    roleId: assigned.roleObjectId ? (assigned.roleObjectId as any) : null,
    role: (customRoleIdOf(role) ? role?.name : dashboardRole || role?.name) || undefined,
    permissions: role?.permissions?.length ? role.permissions : getDefaultPermissionsForRole(dashboardRole),
    reportingManagerId: input.reportingManagerId ? (input.reportingManagerId as any) : undefined,
    twoFactorEnabled: Boolean(input.twoFactorEnabled),
    startDate: input.startDate ? new Date(input.startDate) : new Date(),
    assignedStores: input.assignedStores || [],
    primaryStoreId: input.primaryStoreId || '',
    restrictToAssignment: Boolean(input.restrictToAssignment && isOptionallyScopedRole(dashboardRole)),
    location: stallAssignment ? [stallAssignment.areaName] : input.location || [],
    notes: input.notes || (stallAssignment ? `Stall manager for ${stallAssignment.stallCode}` : ''),
    metadata: stallAssignment,
    status: 'active',
    emailVerified: Boolean(input.emailVerifiedToken),
  });
  const uniqueId = await claimPublicId(AdminDirectoryUser, created._id, 'USR');
  created.set('uniqueId', uniqueId);
  if (stallAssignment) {
    await ContainerStall.updateOne({ _id: stallAssignment.stallId }, { managerUserId: created._id });
  }

  if (dashboardRole) {
    try {
      await repo.upsertDashboardLogin(
        email,
        {
          password: hashedPassword,
          name: created.name,
          role: dashboardRole,
          customRoleId: customRoleIdOf(role),
          assignedStores: input.assignedStores || [],
          primaryStoreId: input.primaryStoreId || '',
          // The login row's own copy of the location, used to build the JWT scope at login.
          hubKey: input.primaryStoreId || input.assignedStores?.[0] || '',
          restrictToAssignment: Boolean(input.restrictToAssignment && isOptionallyScopedRole(dashboardRole)),
          metadata: stallAssignment,
        },
        { upsert: true },
      );
      logger.info('Synced user to dashboard login', { email, dashboardRole });
    } catch (err) {
      logger.warn('Failed to sync user to dashboard login', { email, error: (err as Error).message });
    }
  }

  await recordAuditLog({
    module: 'admin',
    action: 'user_create',
    entityType: 'User',
    entityId: created._id.toString(),
    ...auditActor(actor),
    details: { email, role: assigned.displayName },
  });
  await invalidateUsersCache();

  const roleName = assigned.displayName;
  const mailed = await sendAdminUserCreatedEmail({
    to: email,
    name: created.name,
    roleName,
    department: created.department,
    uniqueId,
    loginEmail: email,
    password: input.password,
  });
  if (!mailed.sent) {
    logger.error('Credentials email failed after user create', { email, error: mailed.userMessage || mailed.internalError });
    throw new AppError(
      `The user was created, but the login email could not be sent to ${email}. ${mailed.userMessage || 'Use Reset password to send credentials again.'}`,
      502,
      'EMAIL_DELIVERY_FAILED',
    );
  }
  void sendAdminCreationConfirmationEmail({
    to: createdByEmail,
    createdUserEmail: email,
    createdUserName: created.name,
    roleName,
    department: created.department,
  });

  const obj = created.toObject() as Record<string, any>;
  return formatDirectoryUser(obj, role);
}

export async function sendCreateUserOtp(email: string, requestedByUserId?: string, requestedByEmail?: string, newUserName?: string) {
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await repo.findDirectoryUserByEmail(normalizedEmail);
  if (existing) throw AppError.conflict('User with this email already exists', 'USER_EXISTS');

  const otp = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
  const otpHash = crypto
    .createHash('sha256')
    .update(`${normalizedEmail}|${otp}|${process.env.OTP_HASH_SECRET || 'selorg-admin-otp'}`)
    .digest('hex');

  const verification = await repo.createEmailVerification({
    email: normalizedEmail,
    otpHash,
    requestedByUserId: requestedByUserId || null,
    expiresAt,
  });

  const mailed = await sendAdminUserOtpEmail({
    to: normalizedEmail,
    otp,
    expiresInMinutes: OTP_EXPIRY_MINUTES,
    newUserName: newUserName?.trim() || normalizedEmail,
    newUserEmail: normalizedEmail,
  });
  if (!mailed.sent) {
    const allowDevCode = process.env.NODE_ENV !== 'production' && mailed.configured === false;
    if (!allowDevCode) {
      await repo.deleteVerification(verification._id.toString()).catch(() => undefined);
      throw new AppError(
        mailed.userMessage || `Unable to send the verification code to ${normalizedEmail}. Check email settings and try again.`,
        502,
        'EMAIL_DELIVERY_FAILED',
      );
    }
    logger.warn('Email is not configured; OTP kept for local dev only', { newUserEmail: normalizedEmail });
  }

  await recordAuditLog({
    module: 'admin',
    action: 'user_create_otp_sent',
    entityType: 'UserEmailVerification',
    entityId: verification._id.toString(),
    details: { email: normalizedEmail, sentTo: normalizedEmail, requestedBy: requestedByEmail || null },
  });

  const payload: Record<string, unknown> = {
    verificationRequestId: verification._id.toString(),
    expiresAt: expiresAt.toISOString(),
    sentTo: normalizedEmail,
  };
  if (!mailed.sent && process.env.NODE_ENV !== 'production') payload.devOtp = otp;
  return payload;
}

export async function verifyCreateUserOtp(email: string, otp: string, verificationRequestId: string) {
  const normalizedEmail = email.trim().toLowerCase();
  const verification = await repo.findValidVerification(normalizedEmail, verificationRequestId);
  if (!verification) throw AppError.badRequest('OTP request is invalid or expired. Please resend OTP.', undefined);
  if (verification.attempts >= OTP_MAX_ATTEMPTS) {
    throw new AppError('Maximum OTP attempts exceeded. Please resend OTP.', 429, 'OTP_ATTEMPTS_EXCEEDED');
  }

  const computedHash = crypto
    .createHash('sha256')
    .update(`${normalizedEmail}|${String(otp).trim()}|${process.env.OTP_HASH_SECRET || 'selorg-admin-otp'}`)
    .digest('hex');
  if (verification.otpHash !== computedHash) {
    verification.attempts += 1;
    await verification.save();
    throw AppError.badRequest('Invalid OTP', undefined);
  }

  verification.verifiedAt = new Date();
  await verification.save();
  await recordAuditLog({ module: 'admin', action: 'user_create_otp_verified', entityType: 'UserEmailVerification', entityId: verification._id.toString(), details: { email: normalizedEmail } });

  return { emailVerifiedToken: verification._id.toString(), email: normalizedEmail };
}

export interface UpdateUserInput {
  name?: string;
  department?: string;
  roleId?: string;
  status?: string;
  reportingManagerId?: string;
  location?: string[];
  notes?: string;
  assignedStores?: string[];
  primaryStoreId?: string;
  restrictToAssignment?: boolean;
}

export async function updateUser(id: string, input: UpdateUserInput, actor?: UserActor) {
  const user = await repo.findDirectoryUserByIdRaw(id);
  if (!user) throw AppError.notFound('User', id);

  let role: Record<string, any> | null = null;
  const roleChanging = !!input.roleId && input.roleId !== user.roleId?.toString();
  if (roleChanging) {
    role = await repo.findRoleByIdRaw(input.roleId!);
    if (!role) throw AppError.notFound('Role', input.roleId);
  }
  const previousRole = user.role;
  const deactivating = !!input.status && input.status !== 'active' && user.status === 'active';

  assertMayTouchSuperAdmin(actor, previousRole, role?.name);
  if (isSuperAdminRole(previousRole) && ((roleChanging && !isSuperAdminRole(role?.name)) || deactivating)) {
    await assertNotLastSuperAdmin(user.email);
  }
  if (roleChanging) await assertRoleKeepsDashboardAccess(user.email, role?.name, role);

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const track = (field: string, from: unknown, to: unknown) => {
    if (to !== undefined && to !== from) changes[field] = { from, to };
  };
  track('name', user.name, input.name || undefined);
  track('department', user.department, input.department);
  track('status', user.status, input.status);
  // Location changes alter what the user can see, so they are audited like role changes.
  if (input.assignedStores !== undefined) track('assignedStores', (user.assignedStores ?? []).join(','), input.assignedStores.join(','));
  if (input.primaryStoreId !== undefined) track('primaryStoreId', user.primaryStoreId ?? '', input.primaryStoreId);

  if (input.name) user.name = input.name;
  if (input.department !== undefined) user.department = input.department;
  if (roleChanging) {
    user.roleId = input.roleId as any;
    user.role = role?.name;
    user.permissions = role?.permissions || [];
  }
  if (input.status) user.status = input.status as any;
  if (input.reportingManagerId !== undefined) user.reportingManagerId = input.reportingManagerId as any;
  if (input.location !== undefined) user.location = input.location;
  if (input.notes !== undefined) user.notes = input.notes;
  if (input.assignedStores !== undefined) user.assignedStores = input.assignedStores;
  if (input.primaryStoreId !== undefined) user.primaryStoreId = input.primaryStoreId;
  if (input.restrictToAssignment !== undefined) {
    track('restrictToAssignment', Boolean(user.restrictToAssignment), input.restrictToAssignment);
    user.restrictToAssignment = input.restrictToAssignment;
  }
  const effectiveRole = loginRoleFor(role ?? (user.roleId ? await repo.findRoleByIdRaw(String(user.roleId)) : null), user.role);
  if (user.restrictToAssignment && !isOptionallyScopedRole(effectiveRole)) user.restrictToAssignment = false;
  assertRestrictionHasLocation(effectiveRole, user.restrictToAssignment, [user.primaryStoreId, ...(user.assignedStores ?? [])]);

  await user.save();
  await syncDashboardLogin(user);

  const updatedRole = user.roleId ? await repo.findRoleByIdRaw(user.roleId.toString()) : null;
  await recordAuditLog({
    module: 'admin',
    action: roleChanging ? 'role_assign' : 'user_update',
    entityType: 'User',
    entityId: id,
    ...auditActor(actor),
    severity: roleChanging || deactivating ? 'warning' : undefined,
    details: {
      email: user.email,
      ...(roleChanging ? { previousRole, newRole: user.role } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(Object.keys(changes).length ? { changes } : {}),
    },
  });
  await invalidateUsersCache();

  return formatDirectoryUser(user.toObject() as Record<string, any>, updatedRole);
}

export async function deleteUser(id: string, actorEmail?: string, actor?: UserActor) {
  const user = await repo.findDirectoryUserByIdRaw(id);
  if (!user) throw AppError.notFound('User', id);
  if (actorEmail && user.email.toLowerCase() === actorEmail.toLowerCase()) {
    throw AppError.badRequest('You cannot delete your own account.');
  }
  assertMayTouchSuperAdmin(actor, user.role);
  if (isSuperAdminRole(user.role)) await assertNotLastSuperAdmin(user.email);
  const meta = user.metadata as { stallId?: string } | undefined;
  if (meta?.stallId && mongoose.Types.ObjectId.isValid(meta.stallId)) {
    await ContainerStall.updateOne({ _id: meta.stallId, managerUserId: user._id }, { $unset: { managerUserId: 1 } });
  }
  const { disconnectDashboardEmail } = await import('../../services/admin-realtime');
  await disconnectDashboardEmail(user.email);
  await repo.deleteDashboardLoginByEmail(user.email);
  await repo.deleteDirectoryUser(id);
  await recordAuditLog({
    module: 'admin',
    action: 'user_delete',
    entityType: 'User',
    entityId: id,
    severity: 'critical',
    ...auditActor(actor),
    details: { email: user.email, role: user.role },
  });
  await invalidateUsersCache();
}

export async function assignRole(id: string, roleId: string, actor?: UserActor) {
  const user = await repo.findDirectoryUserByIdRaw(id);
  if (!user) throw AppError.notFound('User', id);
  const resolved = await resolveAssignedRole(roleId);
  const role = resolved.role;
  if (!role || !resolved.roleObjectId) throw AppError.notFound('Role', roleId);
  roleId = resolved.roleObjectId;

  const previousRole = user.role;
  assertMayTouchSuperAdmin(actor, previousRole, role.name);
  if (isSuperAdminRole(previousRole) && !isSuperAdminRole(role.name)) await assertNotLastSuperAdmin(user.email);
  await assertRoleKeepsDashboardAccess(user.email, role.name, role);

  user.roleId = roleId as any;
  user.role = role.name;
  user.permissions = role.permissions;
  await user.save();
  await syncDashboardLogin(user);

  await recordAuditLog({
    module: 'admin',
    action: 'role_assign',
    entityType: 'User',
    entityId: id,
    severity: 'warning',
    ...auditActor(actor),
    details: { email: user.email, roleId: String(roleId), previousRole, newRole: role.name },
  });
  await invalidateUsersCache();

  return formatDirectoryUser(user.toObject() as Record<string, any>, role);
}

export async function resetPassword(id: string, sendEmail: boolean, actor?: UserActor) {
  const user = await repo.findDirectoryUserByIdRaw(id);
  if (!user) throw AppError.notFound('User', id);
  assertMayTouchSuperAdmin(actor, user.role);

  const plainPassword = generateTempPassword();
  await applyPasswordReset(user, plainPassword, sendEmail);

  await recordAuditLog({
    module: 'admin',
    action: 'user_password_reset',
    entityType: 'User',
    entityId: id,
    ...auditActor(actor),
    details: { email: user.email, emailSent: sendEmail },
  });
  await invalidateUsersCache();

  return {
    ...(sendEmail ? {} : { newPassword: plainPassword }),
    message: 'Password has been reset',
    emailSent: sendEmail,
  };
}

export interface BulkUserActionInput {
  action: 'activate' | 'deactivate' | 'assign_role' | 'update' | 'reset_password';
  userIds: string[];
  roleId?: string;
  updates?: { status?: string; department?: string; notes?: string };
  sendEmail?: boolean;
}

export async function bulkUserAction(input: BulkUserActionInput, actor?: UserActor) {
  let role: Record<string, any> | null = null;
  if (input.action === 'assign_role') {
    if (!input.roleId) throw AppError.badRequest('roleId is required for assign_role action');
    role = await repo.findRoleByIdRaw(input.roleId);
    if (!role) throw AppError.notFound('Role', input.roleId);
  }
  if (input.action === 'update' && (!input.updates || typeof input.updates !== 'object')) {
    throw AppError.badRequest('updates object is required for update action');
  }

  const results: { updated: number; failed: number; errors: Array<{ userId: string; error: string }>; passwords: Array<{ userId: string; email: string; newPassword: string }> } = {
    updated: 0,
    failed: 0,
    errors: [],
    passwords: [],
  };

  for (const id of input.userIds) {
    try {
      const user = await repo.findDirectoryUserByIdRaw(id);
      if (!user) {
        results.failed++;
        results.errors.push({ userId: id, error: 'User not found' });
        continue;
      }

      const previousRole = user.role;
      const deactivating =
        input.action === 'deactivate' || (input.action === 'update' && !!input.updates?.status && input.updates.status !== 'active');
      const demoting = input.action === 'assign_role' && !!role && !isSuperAdminRole(role.name);
      assertMayTouchSuperAdmin(actor, previousRole, role?.name);
      if (isSuperAdminRole(previousRole) && (deactivating || demoting)) await assertNotLastSuperAdmin(user.email);
      if (input.action === 'assign_role' && role) await assertRoleKeepsDashboardAccess(user.email, role.name, role);

      if (input.action === 'activate') {
        user.status = 'active';
      } else if (input.action === 'deactivate') {
        user.status = 'inactive';
      } else if (input.action === 'assign_role' && role) {
        user.roleId = input.roleId as any;
        user.role = role.name;
        user.permissions = role.permissions;
      } else if (input.action === 'update' && input.updates) {
        if (input.updates.status) user.status = input.updates.status as any;
        if (input.updates.department !== undefined) user.department = input.updates.department;
        if (input.updates.notes !== undefined) user.notes = input.updates.notes;
      } else if (input.action === 'reset_password') {
        const plainPassword = generateTempPassword();
        await applyPasswordReset(user, plainPassword, input.sendEmail !== false);
        results.passwords.push({ userId: id, email: user.email, newPassword: plainPassword });
      }

      if (input.action !== 'reset_password') await user.save();
      if (input.action === 'assign_role') await syncDashboardLogin(user);
      if (deactivating) {
        const { disconnectDashboardEmail } = await import('../../services/admin-realtime');
        await disconnectDashboardEmail(user.email);
      }
      results.updated++;

      const auditAction = input.action === 'assign_role' ? 'role_assign' : input.action === 'reset_password' ? 'user_password_reset' : 'user_update';
      await recordAuditLog({
        module: 'admin',
        action: auditAction,
        entityType: 'User',
        entityId: id,
        ...auditActor(actor),
        severity: input.action === 'assign_role' || deactivating ? 'warning' : undefined,
        details: {
          action: input.action,
          email: user.email,
          ...(input.action === 'assign_role' ? { roleId: input.roleId, previousRole, newRole: user.role } : {}),
          updates: input.action === 'update' ? input.updates : undefined,
        },
      });
    } catch (err) {
      results.failed++;
      results.errors.push({ userId: id, error: (err as Error).message });
    }
  }

  await invalidateUsersCache();
  return results;
}
