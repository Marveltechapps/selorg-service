import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { HHDUser, IHHDUser } from './hhd.models';
import { UserRole } from './hhd.constants';
import { tokenTenantError } from '../../tenancy/tokenTenant';

export interface HHDJwtPayload {
  id: string;
  sid?: string;
  typ?: string;
  role?: string;
}

function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    logger.error('[HHD Auth] JWT_SECRET is not configured');
    throw new AppError('Authentication service misconfigured', 500, 'INTERNAL_ERROR');
  }
  return secret;
}

/**
 * HHD-specific JWT protect middleware.
 * Verifies Bearer token, audience (`typ=hhd`), session binding (`sid`), loads user.
 */
export async function protect(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    let token: string | undefined;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
      return next(new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED'));
    }

    let decoded: HHDJwtPayload;
    try {
      decoded = jwt.verify(token, requireJwtSecret()) as HHDJwtPayload;
    } catch (err) {
      const msg = (err as Error).name;
      logger.warn('[HHD Auth] JWT verification failed', { error: (err as Error).message });
      if (msg === 'TokenExpiredError') {
        return next(new AppError('Session expired. Please sign in again.', 401, 'SESSION_EXPIRED'));
      }
      return next(new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED'));
    }
    if (tokenTenantError(decoded as unknown as Record<string, unknown>, req.brand)) {
      return next(new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED'));
    }

    const typ = String(decoded.typ || '').toLowerCase();
    const role = String(decoded.role || '').toLowerCase();

    // Reject non-HHD audiences (picker / refresh tokens / etc.)
    if (typ === 'hhd_refresh') {
      return next(new AppError('Refresh token cannot access HHD APIs', 401, 'AUTH_REQUIRED'));
    }
    if (typ === 'picker' || role === 'workforce_picker') {
      return next(new AppError('Picker tokens cannot access HHD APIs', 403, 'AUTH_WRONG_AUDIENCE'));
    }
    if (typ && typ !== 'hhd') {
      return next(new AppError('Wrong token audience for HHD APIs', 403, 'AUTH_WRONG_AUDIENCE'));
    }

    const user = await HHDUser.findById(decoded.id).select('-password').lean<IHHDUser>();
    if (!user) {
      return next(new AppError('Session expired. Please sign in again.', 401, 'SESSION_EXPIRED'));
    }

    if (user.isActive === false) {
      return next(new AppError('User account is inactive', 403, 'USER_INACTIVE'));
    }

    // Session binding: after logout sessionToken is null → prior JWTs rejected.
    if (!user.sessionToken || !decoded.sid || decoded.sid !== user.sessionToken) {
      return next(new AppError('Session expired. Please log in again.', 401, 'AUTH_SESSION_EXPIRED'));
    }

    req.hhdUser = {
      id: (user._id as { toString(): string }).toString(),
      mobile: user.mobile || '',
      role: user.role,
    };

    next();
  } catch (error) {
    next(error);
  }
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
      return next(
        new AppError(
          `User role '${req.hhdUser.role}' is not authorized to access this route`,
          403,
          'ACCESS_DENIED',
        ),
      );
    }
    next();
  };
}
