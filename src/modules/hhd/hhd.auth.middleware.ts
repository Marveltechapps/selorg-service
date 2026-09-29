import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { UserRole } from './hhd.constants';
import { verifyHsdAccessToken } from './hhd.access.service';

export type { HsdJwtPayload as HHDJwtPayload } from './hhd.access.service';

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.slice(7).trim() || undefined;
  }
  return undefined;
}

/**
 * HSD protect middleware. Verifies the Bearer token (audience `typ=hhd`,
 * session binding `sid`), loads the device account and enforces that it is
 * linked to an ACTIVE workforce account with the Picker role.
 */
export async function protect(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = bearerToken(req);
    if (!token) {
      return next(new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED'));
    }
    const { user, picker } = await verifyHsdAccessToken(token);
    req.hhdUser = {
      id: String(user._id),
      mobile: user.mobile || '',
      role: user.role,
      pickerId: String(picker._id),
    };
    next();
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500) {
      logger.warn('[HSD Auth] Request rejected', { code: error.code, path: req.originalUrl });
    }
    next(error);
  }
}

/**
 * Like protect() but never rejects: attaches req.hhdUser when a valid HSD
 * session is present. Used by logout so a stale/expired access token can
 * still revoke its refresh token.
 */
export async function optionalProtect(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = bearerToken(req);
  if (!token) return next();
  try {
    const { user, picker } = await verifyHsdAccessToken(token);
    req.hhdUser = {
      id: String(user._id),
      mobile: user.mobile || '',
      role: user.role,
      pickerId: String(picker._id),
    };
  } catch {
    // Anonymous request — handler decides what it can do without a session.
  }
  next();
}

/**
 * HHD role-based authorization. Must be used after protect().
 */
export function authorize(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.hhdUser) {
      return next(new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED'));
    }
    if (!roles.includes(req.hhdUser.role as UserRole)) {
      return next(new AppError('You are not authorized to access this route', 403, 'ACCESS_DENIED'));
    }
    next();
  };
}
