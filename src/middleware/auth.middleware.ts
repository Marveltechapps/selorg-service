import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { getAdminJwtSecret, getCustomerJwtSecret, tokenBlocklist } from '../utils/auth';
import { getDefaultPermissionsForRole, userHasAllPermissions } from '../config/permissions';
import { logger } from '../utils/logger';
import { ResponseFormatter } from '../utils/response';
import { databaseServiceError } from '../database/db-error';
import { CustomerUser } from '../modules/auth/auth.model';
import { readCustomerAuthCache, writeCustomerAuthCache } from './customer-auth-cache';
import { parseScopeClaim } from '../modules/admin/admin-scope.service';
import { getLiveAccount, resolvePermissionsForRole, sameRole } from '../modules/admin/rbac.service';
import type { AdminAuthUser, AdminScope } from '../types/express';

/** Throws on startup if JWT_SECRET is missing or too weak. Call once during bootstrap. */
export function validateJWTSecret(): void {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required. Generate one: openssl rand -base64 32');
  }
  if (secret.length < 32) {
    throw new Error(
      `JWT_SECRET must be at least 32 characters long. Current length: ${secret.length}. Generate one: openssl rand -base64 32`,
    );
  }
}

/**
 * Audiences that belong to a different auth domain. Rider tokens are signed with
 * `aud: 'picker'`; when `PICKER_JWT_SECRET` is not configured separately they share
 * the admin secret and would otherwise verify here, granting a rider the default
 * permissions of an admin role. The claim check keeps the domains disjoint
 * regardless of secret configuration.
 */
const FOREIGN_TOKEN_AUDIENCES = new Set(['picker']);

function hasForeignAudience(payload: jwt.JwtPayload): boolean {
  if (!payload?.aud) return false;
  return ([] as string[]).concat(payload.aud as string | string[]).some((aud) => FOREIGN_TOKEN_AUDIENCES.has(aud));
}

function sendAuthError(res: Response, req: Request, status: number, code: string, message: string) {
  // Keep the string `error.code` admin clients already branch on, and also send
  // `appCode` plus a numeric status so this matches ResponseFormatter errors.
  res.status(status).json({
    success: false,
    message,
    data: null,
    error: { code, appCode: code, statusCode: status, message },
    meta: { requestId: req.id, timestamp: new Date().toISOString() },
  });
}

/**
 * Dashboard/admin JWT auth. Verifies the Bearer token, checks the revocation list and the
 * account's current role/status, and attaches `req.user` (roles + RBAC permissions).
 */
export async function authenticateAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const cookieToken = (req.cookies as Record<string, string | undefined>)?.selorg_admin_token;
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;
    const token = cookieToken || bearerToken;

    if (!token) {
      sendAuthError(res, req, 401, 'AUTH_TOKEN_REQUIRED', 'Access token required. Please log in.');
      return;
    }
    let decoded: jwt.JwtPayload;
    try {
      decoded = jwt.verify(token, getAdminJwtSecret()) as jwt.JwtPayload;
    } catch (jwtError) {
      logger.warn('JWT verification failed', { error: (jwtError as Error).message, requestId: req.id, path: req.path });
      const expired = (jwtError as Error).name === 'TokenExpiredError';
      sendAuthError(
        res,
        req,
        401,
        expired ? 'AUTH_TOKEN_EXPIRED' : 'AUTH_TOKEN_INVALID',
        expired ? 'Your session has expired. Please sign in again.' : 'Invalid or malformed token. Please sign in again.',
      );
      return;
    }

    if (hasForeignAudience(decoded)) {
      logger.warn('Rejected foreign-audience token at admin auth', { aud: decoded.aud, requestId: req.id, path: req.path });
      sendAuthError(res, req, 403, 'AUTH_TOKEN_INVALID', 'This token is not valid for the dashboard API.');
      return;
    }

    if (await tokenBlocklist.has(token)) {
      sendAuthError(res, req, 401, 'AUTH_TOKEN_REVOKED', 'Token has been revoked. Please log in again.');
      return;
    }

    // Shared JWT_SECRET: reject workforce/picker AND customer-storefront tokens on admin routes.
    const typ = String(decoded.typ || decoded.tokenType || '').toLowerCase();
    const claimRole = String(decoded.role || decoded.roleId || '').toLowerCase();
    if (typ === 'picker' || claimRole === 'picker' || claimRole === 'workforce_picker' || (decoded.sid && !decoded.email)) {
      sendAuthError(res, req, 403, 'AUTH_WRONG_AUDIENCE', 'Picker tokens cannot access admin APIs.');
      return;
    }
    const isCustomerShaped =
      !decoded.email &&
      !claimRole &&
      !!(decoded.sub || decoded.phoneNumber) &&
      !decoded.userId &&
      !decoded.id;
    if (isCustomerShaped || typ === 'customer' || claimRole === 'customer') {
      logger.warn('Rejected customer token at admin auth', { requestId: req.id, path: req.path });
      sendAuthError(res, req, 403, 'AUTH_WRONG_AUDIENCE', 'Customer tokens cannot access admin APIs.');
      return;
    }

    // The token's role and scope were fixed at sign-in. If the account was removed, deactivated
    // or given another role since, the session ends so the next sign-in picks up the new role
    // *and* its location scope — a stale token must never keep the old grants.
    const account = await getLiveAccount(String(decoded.userId || decoded.id || ''));
    if (account === null) {
      sendAuthError(res, req, 401, 'AUTH_ACCOUNT_REMOVED', 'This account no longer exists. Please contact an administrator.');
      return;
    }
    if (account && !account.active) {
      sendAuthError(res, req, 401, 'AUTH_ACCOUNT_INACTIVE', 'This account is inactive. Please contact an administrator.');
      return;
    }
    const tokenCustomRoleId = decoded.customRoleId ? String(decoded.customRoleId) : '';
    if (account && (!sameRole(account.role, decoded.role) || (account.customRoleId ?? '') !== tokenCustomRoleId)) {
      sendAuthError(res, req, 401, 'AUTH_ROLE_CHANGED', 'Your role was changed. Please sign in again.');
      return;
    }
    // The scope in the token must still match the stored assignment. Tokens from before the
    // fingerprint existed carry none and run until they expire.
    if (account?.scopeFp && typeof decoded.scopeFp === 'string' && decoded.scopeFp !== account.scopeFp) {
      sendAuthError(res, req, 401, 'AUTH_SCOPE_CHANGED', 'Your location assignment was changed. Please sign in again.');
      return;
    }

    const assignedStores: string[] = Array.isArray(decoded.assignedStores) ? decoded.assignedStores : [];
    const primaryStoreId = decoded.primaryStoreId || '';

    /**
     * Location scope comes from the signed `scope` claim only — it is resolved at login from the
     * user's stored assignment (admin-scope.service.ts). There is deliberately no fallback to a
     * default warehouse: a token without a scope gets an empty one, and `requireScope` then
     * refuses the request with SCOPE_NOT_ASSIGNED. Tokens issued before this claim existed
     * therefore need a fresh login, which is the safe direction to fail.
     */
    const scope: AdminScope =
      parseScopeClaim(decoded.scope) ?? {
        mode: 'location',
        types: [],
        warehouseKeys: [],
        storeIds: [],
        primary: null,
      };

    // Kept for the many handlers that still read `warehouseKey`/`hubKey` directly; both are
    // derived from the scope, never from an env default.
    const warehouseKey = scope.primary?.type === 'warehouse' ? scope.primary.key : undefined;
    const hubKey = scope.primary?.key;

    let tokenPermissions: string[] = Array.isArray(decoded.permissions) ? [...decoded.permissions] : [];
    if (tokenPermissions.length === 0) {
      tokenPermissions = getDefaultPermissionsForRole(decoded.role || decoded.roleId);
    }
    const permissions = resolvePermissionsForRole(decoded.role, tokenPermissions, tokenCustomRoleId || null);

    const user: AdminAuthUser = {
      userId: decoded.userId || decoded.id || '',
      email: decoded.email,
      roleId: decoded.roleId || decoded.role,
      role: decoded.role,
      ...(tokenCustomRoleId ? { customRoleId: tokenCustomRoleId } : {}),
      name: decoded.name || '',
      permissions,
      assignedStores,
      primaryStoreId,
      warehouseKey,
      hubKey,
      scope,
    };
    req.user = user;
    next();
  } catch (error) {
    logger.error('Authentication error', { error: (error as Error).message, requestId: req.id, path: req.path });
    sendAuthError(res, req, 500, 'AUTH_ERROR', 'Authentication service error');
  }
}

/**
 * Must run after authenticateAdmin. `requireRole('admin', 'super_admin')`. A request the central
 * RBAC guard has already authorized passes: role lists here predate the permission registry.
 */
export function requireRole(...allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      sendAuthError(res, req, 401, 'AUTH_REQUIRED', 'Authentication required');
      return;
    }
    if (req.rbac?.authorized) {
      next();
      return;
    }
    const userRole = req.user.role || req.user.roleId;
    const hasAccess = allowedRoles.includes(userRole || '') || allowedRoles.includes('*') || req.user.role === 'super_admin';
    if (!hasAccess) {
      logger.warn('Access denied', { userId: req.user.userId, userRole, requiredRoles: allowedRoles, path: req.path });
      sendAuthError(res, req, 403, 'ACCESS_DENIED', `Access denied. Required role: ${allowedRoles.join(' or ')}`);
      return;
    }
    next();
  };
}

/** Must run after authenticateAdmin. `requirePermission('orders.refund')`. */
export function requirePermission(...requiredPermissions: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      sendAuthError(res, req, 401, 'AUTH_REQUIRED', 'Authentication required');
      return;
    }
    if (req.rbac?.authorized) {
      next();
      return;
    }
    const hasPermission = userHasAllPermissions(req.user.permissions || [], requiredPermissions);
    if (!hasPermission) {
      logger.warn('Permission denied', { userId: req.user.userId, requiredPermissions, path: req.path });
      sendAuthError(res, req, 403, 'PERMISSION_DENIED', `Permission denied. Required: ${requiredPermissions.join(', ')}`);
      return;
    }
    next();
  };
}

// --- Customer (storefront) auth --------------------------------------------

/**
 * JWT failures stay 401. Database checkout and connectivity failures stay 503.
 * Anything else is 500. A database error must not be reported as a bad token.
 */
export function classifyCustomerAuthError(err: unknown): { status: number; message: string; appCode: string } {
  const name = err instanceof Error ? err.name : '';
  if (name === 'TokenExpiredError') {
    return {
      status: 401,
      message: 'Your session has expired. Please sign in again.',
      appCode: 'AUTH_TOKEN_EXPIRED',
    };
  }
  if (name === 'JsonWebTokenError' || name === 'NotBeforeError' || name === 'UnauthorizedError') {
    return { status: 401, message: 'Invalid authentication token.', appCode: 'AUTH_TOKEN_INVALID' };
  }
  const database = databaseServiceError(err);
  if (database) {
    return { status: database.statusCode, message: database.message, appCode: database.appCode };
  }
  return { status: 500, message: 'Internal server error', appCode: 'INTERNAL_ERROR' };
}

/** What a loaded customer profile means for a token. A missing row is not a valid session. */
export function customerAuthDecision(profile: { status?: string } | null | undefined): 'ok' | 'missing' | 'blocked' | 'inactive' {
  if (!profile) return 'missing';
  if (profile.status === 'blocked') return 'blocked';
  if (profile.status === 'inactive') return 'inactive';
  return 'ok';
}

export async function resolveCustomerFromToken(
  token: string,
): Promise<{ _id: string; profile?: Record<string, unknown> } | null | 'blocked' | 'inactive' | 'wrong_audience' | 'revoked'> {
  const payload = jwt.verify(token, getCustomerJwtSecret()) as jwt.JwtPayload;
  const typ = String(payload.typ || payload.tokenType || '').toLowerCase();
  const role = String(payload.role || payload.roleId || '').toLowerCase();
  if (typ === 'picker' || role === 'picker' || role === 'workforce_picker') {
    return 'wrong_audience';
  }
  if (!payload?.sub || !mongoose.Types.ObjectId.isValid(String(payload.sub))) return null;

  // Revocation before CustomerUser.findById — skips Mongo for revoked sessions (Phase 19 memo still applies).
  if (await tokenBlocklist.has(token)) return 'revoked';

  // Hot path: reuse a short-lived profile so browse traffic does not findById on every call.
  // Logout still hits the blocklist above, so a revoked token never uses this cache.
  const userId = String(payload.sub);
  let profile = readCustomerAuthCache(userId) as { status?: string } | null;
  if (!profile) {
    profile = await CustomerUser.findById(userId).select('-passwordHash').lean();
    if (profile) writeCustomerAuthCache(userId, profile as unknown as Record<string, unknown>);
  }
  const decision = customerAuthDecision(profile);
  if (decision === 'missing') return null;
  if (decision === 'blocked') return 'blocked';
  if (decision === 'inactive') return 'inactive';
  return { _id: String(payload.sub), profile: profile as unknown as Record<string, unknown> };
}

/** Required customer auth: verifies the Bearer JWT and attaches `req.customer`. */
export async function authenticateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  const deny = (status: number, message: string, appCode: string) => {
    res.status(status).json(ResponseFormatter.error(message, status, null, { appCode }));
  };
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      deny(401, 'Authentication required. Please sign in.', 'AUTH_TOKEN_REQUIRED');
      return;
    }
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
      deny(401, 'Invalid authorization format. Expected a Bearer token.', 'AUTH_TOKEN_INVALID');
      return;
    }
    const token = parts[1];

    let resolved;
    try {
      resolved = await resolveCustomerFromToken(token);
    } catch (authErr) {
      const classified = classifyCustomerAuthError(authErr);
      if (classified.status !== 401) {
        logger.error('Customer auth failed for a non-token reason', {
          appCode: classified.appCode,
          error: authErr instanceof Error ? authErr.message : String(authErr),
        });
      }
      deny(classified.status, classified.message, classified.appCode);
      return;
    }
    if (resolved === 'revoked') {
      deny(401, 'This session has been revoked. Please sign in again.', 'AUTH_TOKEN_REVOKED');
      return;
    }
    if (resolved === 'blocked') {
      deny(403, 'Your account has been blocked. Please contact support.', 'ACCOUNT_BLOCKED');
      return;
    }
    if (resolved === 'inactive') {
      deny(403, 'This account is closed. Please contact support.', 'ACCOUNT_INACTIVE');
      return;
    }
    if (resolved === 'wrong_audience') {
      deny(401, 'Token is not valid for the customer API.', 'AUTH_WRONG_AUDIENCE');
      return;
    }
    if (!resolved) {
      deny(401, 'Invalid authentication token.', 'AUTH_TOKEN_INVALID');
      return;
    }
    req.customer = resolved;
    next();
  } catch (err) {
    const classified = classifyCustomerAuthError(err);
    logger.error('Customer auth middleware error', {
      appCode: classified.appCode,
      error: (err as Error).message,
    });
    deny(classified.status, classified.message, classified.appCode);
  }
}

/** Attaches `req.customer` when a valid customer JWT is present; never blocks the request. */
export async function optionalCustomerAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  req.customer = undefined;
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return next();
    const parts = String(authHeader).split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) return next();
    const token = parts[1];

    let resolved;
    try {
      resolved = await resolveCustomerFromToken(token);
    } catch (authErr) {
      if (databaseServiceError(authErr)) throw authErr;
      return next();
    }
    if (
      resolved === 'revoked' ||
      resolved === 'blocked' ||
      resolved === 'inactive' ||
      resolved === 'wrong_audience' ||
      !resolved
    ) {
      return next();
    }
    req.customer = resolved;
    next();
  } catch (err) {
    if (databaseServiceError(err)) {
      next(err);
      return;
    }
    logger.warn('optionalCustomerAuth error', { error: (err as Error).message });
    req.customer = undefined;
    next();
  }
}
