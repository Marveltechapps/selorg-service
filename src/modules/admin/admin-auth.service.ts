import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getAdminJwtSecret, revokeToken } from '../../utils/auth';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import * as repo from './admin.repository';
import * as lockout from './admin-login-lockout';
import { buildScopeForUser, scopeIsUnassigned } from './admin-scope.service';
import { recordAuditLog } from '../../services/audit.service';
import { resolvePermissionsForRole } from './rbac.service';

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
  const permissions = resolvePermissionsForRole(user.role, legacyPermissions);

  const assignedStores = user.assignedStores || [];
  const primaryStoreId = user.primaryStoreId || assignedStores[0] || '';
  const roleNormalized = user.role ? user.role.toLowerCase().trim() : '';

  // Location scope is resolved here, from the stored assignment, and signed into the token.
  // Nothing downstream can widen it (see middleware/scope.middleware.ts).
  const scope = await buildScopeForUser({
    role: roleNormalized,
    assignedStores,
    primaryStoreId,
    hubKey: user.hubKey || '',
  });

  // A location role with no resolvable location is refused outright rather than being dropped
  // onto a default warehouse. Stall managers are the exception: they are created first and
  // assigned to a container stall afterwards, so an empty scope must still be allowed to sign in.
  if (scopeIsUnassigned(scope) && roleNormalized !== 'stall_manager') {
    logger.warn('Login refused: no location assigned', { email: user.email, role: roleNormalized });
    throw AppError.forbidden(
      'Your account is not assigned to a warehouse or dark store. Ask an administrator to assign one.',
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
      permissions,
      assignedStores,
      primaryStoreId,
      hubKey: user.hubKey || '',
      scope,
    },
    getAdminJwtSecret(),
    { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] },
  );

  const userObj = user.toObject() as Record<string, unknown>;
  delete userObj.password;
  userObj.permissions = permissions;
  userObj.scope = scope;
  return { token, user: userObj };
}

export function checkLockout(email: string) {
  return lockout.isLocked(email);
}

export function recordFailedLogin(email: string) {
  lockout.recordFailure(email);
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

/** Revoke a raw JWT (adds it to the blocklist until its own expiry). */
export function logout(token?: string): void {
  if (!token) throw AppError.badRequest('Authorization Bearer token required for logout.');
  revokeToken(token);
  logger.info('Admin logout', { hasToken: true });
}
