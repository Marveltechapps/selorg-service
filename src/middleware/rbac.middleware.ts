import type { NextFunction, Request, Response } from 'express';
import { authenticateAdmin } from './auth.middleware';
import { hasAnyGrant, hasGrant, type RbacAction } from '../config/rbac';
import { actionFor, matchPolicy } from '../config/rbac-routes';
import { logger } from '../utils/logger';

const API_PREFIX = '/api/v1';

function deny(req: Request, res: Response, modules: string[], action: RbacAction): void {
  logger.warn('RBAC denied', { userId: req.user?.userId, role: req.user?.role, method: req.method, path: req.originalUrl, modules, action });
  void import('../modules/admin-inbox/admin-inbox.service')
    .then(({ safeNotify }) => {
      const actor = req.user?.userId || req.user?.email || 'unknown';
      safeNotify({
        eventType: 'PERMISSION_DENIED',
        sourceService: 'rbac',
        entityId: `${actor}:${req.method}:${(req.originalUrl || '').split('?')[0]}`,
        subjectUserId: req.user?.userId,
        subjectEmail: req.user?.email,
        message: `${req.user?.email || 'A dashboard user'} was denied ${action} on ${modules.join(', ') || 'this module'}`,
        metadata: { method: req.method, path: (req.originalUrl || '').split('?')[0], modules, action },
      });
    })
    .catch(() => undefined);
  res.status(403).json({
    success: false,
    error: {
      code: 'PERMISSION_DENIED',
      message: `Your role does not have "${action}" access to this module.`,
      details: { modules, action },
    },
    meta: { requestId: req.id, timestamp: new Date().toISOString() },
  });
}

/**
 * Central API authorization. Mounted once on `/api/v1` before every router: for any path in
 * `ROUTE_POLICIES` it authenticates the dashboard token and checks the caller's permissions
 * against the owning modules. Paths with no policy pass through untouched.
 *
 * On success it sets `req.rbac`, which the older per-router `requireRole`/`requirePermission`
 * gates honour so they no longer second-guess a decision made here.
 */
export function rbacGuard(req: Request, res: Response, next: NextFunction): void {
  const fullPath = (req.originalUrl || req.url).split('?')[0]!;
  if (!fullPath.startsWith(`${API_PREFIX}/`)) return next();
  const path = fullPath.slice(API_PREFIX.length);
  const hit = matchPolicy(path);
  if (!hit || hit.policy.skip) return next();
  if (req.method === 'OPTIONS') return next();

  authenticateAdmin(req, res, () => {
    const permissions = req.user?.permissions ?? [];
    const { policy, match } = hit;

    if (policy.anyAuthenticated) {
      req.rbac = { authorized: true, modules: [], action: 'view' };
      return next();
    }

    const owners = typeof policy.modules === 'function' ? policy.modules(match) : policy.modules ?? [];
    const action = actionFor(req.method, path, policy);
    let allowed = hasAnyGrant(permissions, owners, action);
    if (!allowed && action === 'view' && policy.read) {
      allowed = policy.read === 'any' ? permissions.length > 0 : hasAnyGrant(permissions, policy.read, 'view');
    }
    if (!allowed) return deny(req, res, owners, action);

    // Data with no location link cannot be narrowed to a scope, so a location-scoped caller
    // (e.g. an Operations Admin restricted to a store group) is refused rather than shown it all.
    if (policy.networkWide && req.user?.scope?.mode === 'location') {
      logger.warn('RBAC scope denied', { userId: req.user?.userId, role: req.user?.role, method: req.method, path: req.originalUrl });
      res.status(403).json({
        success: false,
        error: {
          code: 'SCOPE_VIOLATION',
          message: 'This data covers every location and is only available to network-wide roles.',
          details: { modules: owners, action },
        },
        meta: { requestId: req.id, timestamp: new Date().toISOString() },
      });
      return;
    }

    req.rbac = { authorized: true, modules: owners, action };
    next();
  });
}

/** Route-level check for handlers that need a specific grant beyond the path policy. */
export function requireAccess(moduleId: string, action: RbacAction) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!hasGrant(req.user?.permissions, moduleId, action)) return deny(req, res, [moduleId], action);
    next();
  };
}
