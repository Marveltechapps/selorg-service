import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getAdminJwtSecret, revokeToken } from '../../utils/auth';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import * as repo from './admin.repository';
import * as lockout from './admin-login-lockout';
import { buildScopeForUser, scopeFingerprint, scopeIsUnassigned } from './admin-scope.service';
import { recordAuditLog } from '../../services/audit.service';
import { customRoleBase, invalidateLiveAccounts, resolvePermissionsForRole } from './rbac.service';
import mongoose from 'mongoose';
import { DashboardLoginUser } from './admin-login.model';
import { AdminDirectoryUser } from './admin-directory.model';
import type { ChangePasswordInput, UpdateProfileInput } from './admin.validation';

const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1d';

export interface AdminLoginResult {
  token: string;
  user: Record<string, unknown>;
}

/**
 * Ported from legacy `admin/services/authService.js#authenticateUser`. Login checks the
 * shared `DashboardLoginUser` ("users") collection, NOT the admin employee directory —
 * that's the legacy behavior (confirmed: `authService.js` requires `vendor/models/User`).
 */
/**
 * `requestedRole` is optional and defaults to *no role filter*. The dashboard no longer asks
 * users to pick their own role at sign-in — the server already knows it — so a login that names
 * no role authenticates against whatever role the account actually holds. It previously
 * defaulted to 'admin', which made the strict equality check below reject every non-admin.
 */
export async function login(email: string, password: string, requestedRole = ''): Promise<AdminLoginResult | null> {
  const normalizedEmail = email.toLowerCase().trim();
  const user = await repo.findDashboardLoginByEmail(normalizedEmail);
  if (!user) return null;

  const userRoleLower = user.role ? user.role.toLowerCase().trim() : '';
  const requestedRoleLower = requestedRole ? requestedRole.toLowerCase().trim() : '';
  if (requestedRole && user.role) {
    // Treat 'admin', 'super_admin', 'superadmin', and 'Super Admin' as equivalent.
    const adminAliases = new Set(['admin', 'super_admin', 'superadmin', 'super admin']);
    const userIsAdmin = adminAliases.has(userRoleLower);
    const requestedIsAdmin = adminAliases.has(requestedRoleLower);
    const roleMatches = userRoleLower === requestedRoleLower || (userIsAdmin && requestedIsAdmin);
    if (!roleMatches) return null;
  }

  const ok = await bcrypt.compare(password, user.password);
  if (!ok) return null;
  return issueAdminSession(user);
}

type LoginRow = NonNullable<Awaited<ReturnType<typeof repo.findDashboardLoginByEmail>>>;

/**
 * Signs a dashboard session for an already-verified login (password or OTP). Applies the same
 * account, role and location checks for every sign-in method.
 */
export async function issueAdminSession(user: LoginRow): Promise<AdminLoginResult> {
  const normalizedEmail = String(user.email).toLowerCase().trim();
  const roleNormalizedEarly = user.role ? user.role.toLowerCase().trim() : '';
  const directoryUser = await repo.findDirectoryUserByEmail(normalizedEmail);
  if (roleNormalizedEarly === 'stall_manager' && !directoryUser) {
    throw AppError.forbidden('This stall manager account is inactive. Ask a Super Admin to reactivate it.');
  }
  // Same rule authenticateAdmin applies on every request (rbac.service getLiveAccount).
  if (directoryUser && directoryUser.status !== 'active') {
    throw AppError.forbidden('This account is inactive. Ask a Super Admin to reactivate it.', 'ACCOUNT_INACTIVE');
  }

  // The nine dashboard roles resolve their grants from the role registry (Role documents keyed
  // by systemKey). Only a role outside that registry falls back to its own stored list.
  let legacyPermissions: string[] = [];
  if (directoryUser?.roleId) {
    const roleDoc = await repo.findRoleByIdRaw(String(directoryUser.roleId));
    if (roleDoc?.permissions?.length) legacyPermissions = roleDoc.permissions;
  }
  if (!legacyPermissions.length && directoryUser?.permissions?.length) legacyPermissions = directoryUser.permissions;
  const customRoleId = user.customRoleId ? String(user.customRoleId) : null;
  if (customRoleId && !customRoleBase(customRoleId)) {
    throw AppError.forbidden('Your role no longer exists. Ask an administrator to assign a role.', 'ROLE_REMOVED');
  }
  const permissions = resolvePermissionsForRole(user.role, legacyPermissions, customRoleId);

  const assignedStores = user.assignedStores || [];
  const primaryStoreId = user.primaryStoreId || assignedStores[0] || '';
  const roleNormalized = user.role ? user.role.toLowerCase().trim() : '';

  // Location scope is resolved here, from the stored assignment, and signed into the token.
  // Nothing downstream can widen it (see middleware/scope.middleware.ts).
  const scopeInput = {
    role: roleNormalized,
    assignedStores,
    primaryStoreId,
    hubKey: user.hubKey || '',
    restrictToAssignment: Boolean((user as { restrictToAssignment?: boolean }).restrictToAssignment),
  };
  const scope = await buildScopeForUser(scopeInput);

  // A location role with no resolvable location is refused outright rather than being dropped
  // onto a default warehouse. Stall managers are the exception: they are created first and
  // assigned to a container stall afterwards, so an empty scope must still be allowed to sign in.
  if (scopeIsUnassigned(scope) && roleNormalized !== 'stall_manager') {
    logger.warn('Login refused: no location assigned', { email: user.email, role: roleNormalized });
    throw AppError.forbidden(
      scopeInput.restrictToAssignment
        ? 'Your account is restricted to assigned locations, but none of them is active. Ask an administrator to update your assignment.'
        : 'Your account is not assigned to a warehouse or dark store. Ask an administrator to assign one.',
      'SCOPE_NOT_ASSIGNED',
    );
  }

  const token = jwt.sign(
    {
      id: user._id.toString(),
      userId: user._id.toString(),
      email: user.email,
      role: roleNormalized,
      name: user.name || '',
      roleId: directoryUser?.roleId ? String(directoryUser.roleId) : null,
      customRoleId,
      permissions,
      assignedStores,
      primaryStoreId,
      hubKey: user.hubKey || '',
      scope,
      scopeFp: scopeFingerprint(scopeInput),
    },
    getAdminJwtSecret(),
    { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] },
  );

  if (directoryUser) {
    await AdminDirectoryUser.updateOne({ _id: directoryUser._id }, { $set: { lastLogin: new Date() } }).catch((err) =>
      logger.warn('Could not record last sign-in', { email: normalizedEmail, error: (err as Error).message }),
    );
  }

  const userObj = user.toObject() as Record<string, unknown>;
  delete userObj.password;
  userObj.permissions = permissions;
  userObj.scope = scope;
  return { token, user: userObj };
}

export function checkLockout(email: string) {
  return lockout.isLocked(email);
}

export function recordFailedLogin(email: string): number {
  return lockout.recordFailure(email);
}

export function clearLoginAttempts(email: string) {
  lockout.clearAttempts(email);
}

export async function logAuthEvent(params: {
  action: 'login_success' | 'login_failure' | 'logout';
  userId?: string | null;
  details: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
}): Promise<void> {
  await recordAuditLog({
    module: 'auth',
    action: params.action,
    severity: params.action === 'login_failure' ? 'warning' : 'info',
    userId: params.userId || undefined,
    details: params.details,
    ipAddress: params.ip,
    userAgent: params.userAgent,
  });
}

export interface SelfActor {
  userId: string;
  email: string;
  ip?: string;
  userAgent?: string;
}

export interface SelfProfile {
  name: string;
  phone: string;
  updatedAt: Date | null;
}

async function loadSelf(actor: SelfActor) {
  const login = mongoose.isValidObjectId(actor.userId) ? await DashboardLoginUser.findById(actor.userId) : null;
  if (!login || login.email.toLowerCase() !== actor.email.toLowerCase()) {
    throw AppError.unauthorized('Your session is no longer valid. Please sign in again.', 'AUTH_ACCOUNT_REMOVED');
  }
  const directory = await AdminDirectoryUser.findOne({ email: login.email.toLowerCase() });
  return { login, directory };
}

function phoneOf(directory: { metadata?: Record<string, unknown> } | null): string {
  const phone = directory?.metadata?.phone;
  return typeof phone === 'string' ? phone : '';
}

export async function getProfile(actor: SelfActor): Promise<SelfProfile> {
  const { login, directory } = await loadSelf(actor);
  return {
    name: directory?.name || login.name || '',
    phone: phoneOf(directory),
    updatedAt: directory?.updatedAt ?? login.updatedAt ?? null,
  };
}

export async function updateProfile(actor: SelfActor, input: UpdateProfileInput): Promise<SelfProfile> {
  const { login, directory } = await loadSelf(actor);
  const before = { name: directory?.name || login.name || '', phone: phoneOf(directory) };
  const after = { name: input.name, phone: input.phone ?? before.phone };
  const changes = (Object.keys(after) as Array<keyof typeof after>)
    .filter((field) => after[field] !== before[field])
    .map((field) => ({ field, from: before[field], to: after[field] }));
  if (!changes.length) throw new AppError('Nothing to update: the profile already has these values.', 400, 'NO_CHANGES');

  login.name = after.name;
  await login.save();
  if (directory) {
    directory.name = after.name;
    directory.metadata = { ...(directory.metadata ?? {}), phone: after.phone };
    directory.markModified('metadata');
    await directory.save();
  }
  invalidateLiveAccounts();
  await recordAuditLog({
    module: 'auth',
    action: 'profile_update',
    entityType: 'AdminUser',
    entityId: String(directory?._id ?? login._id),
    userId: actor.userId,
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    details: { changes },
  });
  return { ...after, updatedAt: directory?.updatedAt ?? login.updatedAt };
}

export async function changePassword(actor: SelfActor, input: ChangePasswordInput): Promise<void> {
  const lock = lockout.isLocked(actor.email);
  if (lock.locked) {
    throw new AppError('Too many failed attempts. Please try again later.', 429, 'LOGIN_LOCKED', {
      retryAfterSeconds: lock.retryAfterSeconds,
    });
  }
  const { login, directory } = await loadSelf(actor);
  if (!(await bcrypt.compare(input.currentPassword, login.password))) {
    lockout.recordFailure(actor.email);
    throw new AppError('Current password is incorrect.', 400, 'INVALID_CURRENT_PASSWORD');
  }
  lockout.clearAttempts(actor.email);
  const hashed = await bcrypt.hash(input.newPassword, 10);
  login.password = hashed;
  await login.save();
  if (directory) {
    directory.password = hashed;
    await directory.save();
  }
  await recordAuditLog({
    module: 'auth',
    action: 'password_change',
    entityType: 'AdminUser',
    entityId: String(directory?._id ?? login._id),
    userId: actor.userId,
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    severity: 'warning',
    details: { changes: [{ field: 'password', from: '(hidden)', to: '(changed)' }] },
  });
  const { safeNotify } = await import('../admin-inbox/admin-inbox.service');
  safeNotify({
    eventType: 'PASSWORD_CHANGED',
    sourceService: 'admin-auth',
    entityId: actor.userId,
    subjectUserId: actor.userId,
    subjectEmail: actor.email,
    idempotencyKey: `PASSWORD_CHANGED:${actor.userId}:${Math.floor(Date.now() / 60000)}`,
    message: 'Dashboard password was changed',
  });
}

/** Revoke a raw JWT (adds it to the blocklist until its own expiry). */
export async function logout(token?: string): Promise<void> {
  if (!token) throw AppError.badRequest('Authorization Bearer token required for logout.');
  const decoded = jwt.decode(token) as jwt.JwtPayload | null;
  await revokeToken(token);
  const userId = String(decoded?.userId || decoded?.id || '');
  if (userId) {
    const { disconnectDashboardUser } = await import('../../services/admin-realtime');
    disconnectDashboardUser(userId);
  }
  logger.info('Admin logout', { hasToken: true });
}
