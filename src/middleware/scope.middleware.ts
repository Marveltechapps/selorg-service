/**
 * Location-scope enforcement for dashboard routes. Must run after `authenticateAdmin`.
 *
 * `requireScope(type)` resolves the one location key a request operates on and puts it on
 * `req.locationKey`. The key comes from the authenticated identity's scope; a caller-supplied
 * `storeId` / `warehouseKey` is treated purely as a *narrowing* request and must be a member
 * of that scope, or the request is refused with 403 `SCOPE_VIOLATION`. It can never widen.
 *
 * This is what makes warehouse and dark-store data invisible to each other: handlers read
 * `req.locationKey` and have no way to reach a location the token does not carry.
 */
import type { NextFunction, Request, Response } from 'express';
import { sameLocationKey } from '../modules/admin/admin-scope.service';
import { logger } from '../utils/logger';
import type { LocationType } from '../types/express';

function deny(res: Response, req: Request, status: number, code: string, message: string): void {
  res.status(status).json({
    success: false,
    error: { code, message },
    meta: { requestId: req.id, timestamp: new Date().toISOString() },
  });
}

/** Every place a caller can name a location. All of them are narrowing-only. */
function requestedKey(req: Request): string {
  const body = req.body as Record<string, unknown> | undefined;
  const raw =
    req.query.storeId ??
    req.query.store_id ??
    req.query.warehouseKey ??
    req.query.hubKey ??
    req.params.storeId ??
    req.params.warehouseKey ??
    body?.store_id ??
    body?.storeId ??
    body?.warehouseKey;
  return raw === undefined || raw === null ? '' : String(raw).trim();
}

function humanType(type: LocationType): string {
  return type === 'warehouse' ? 'warehouse' : 'dark store';
}

export function requireScope(type: LocationType) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const scope = req.user?.scope;
    if (!scope) {
      deny(res, req, 401, 'AUTH_REQUIRED', 'Authentication required');
      return;
    }

    const requested = requestedKey(req);

    if (scope.mode === 'global') {
      // A global identity that names no location reads across all of them.
      req.locationKey = requested || null;
      req.locationType = type;
      next();
      return;
    }

    // A scope with no types and no keys is an identity with no location at all — a legacy token
    // issued before the scope claim existed, or a user nobody has assigned yet. Report that
    // rather than "wrong type", which would send the operator looking at the role instead.
    const unassigned = scope.types.length === 0 && scope.warehouseKeys.length === 0 && scope.storeIds.length === 0;
    if (!unassigned && !scope.types.includes(type)) {
      deny(res, req, 403, 'SCOPE_WRONG_TYPE', `Your role does not have access to ${humanType(type)} data.`);
      return;
    }

    const allowed = type === 'warehouse' ? scope.warehouseKeys : scope.storeIds;
    if (allowed.length === 0) {
      deny(
        res,
        req,
        403,
        'SCOPE_NOT_ASSIGNED',
        `Your account is not assigned to a ${humanType(type)}. Ask an administrator to assign one.`,
      );
      return;
    }

    // A caller may only narrow to a location already in scope. The match is
    // case/punctuation-insensitive, but the value used downstream is always *ours* — the key as
    // the scope stores it — so a caller cannot influence the query text at all.
    let effective = scope.primary?.key || allowed[0]!;
    if (requested) {
      const match = allowed.find((k) => sameLocationKey(k, requested));
      if (!match) {
        logger.warn('Scope violation', {
          userId: req.user!.userId,
          role: req.user!.role,
          requested,
          allowed,
          path: req.path,
          requestId: req.id,
        });
        deny(res, req, 403, 'SCOPE_VIOLATION', 'You do not have access to this location.');
        return;
      }
      effective = match;
    } else if (!allowed.some((k) => sameLocationKey(k, effective))) {
      // `primary` belongs to the other location class; use this class's first allowed key.
      effective = allowed[0]!;
    }

    req.locationKey = effective;
    req.locationType = type;
    next();
  };
}

/**
 * The full set of keys a request may read, for endpoints that legitimately span locations
 * (order lists, cross-location reports). `null` means unfiltered — a global identity.
 */
export function scopeKeys(req: Request, type: LocationType): string[] | null {
  const scope = req.user?.scope;
  if (!scope || scope.mode === 'global') return null;
  return type === 'warehouse' ? scope.warehouseKeys : scope.storeIds;
}

/** The effective key for a scoped handler. Throws if the route forgot `requireScope`. */
export function locationKeyOrThrow(req: Request): string {
  const key = req.locationKey;
  if (!key) {
    throw new Error(`locationKey is not set on ${req.method} ${req.path} — requireScope is missing on this route.`);
  }
  return key;
}
