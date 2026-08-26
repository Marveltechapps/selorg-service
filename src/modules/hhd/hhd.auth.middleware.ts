import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { HHDUser, IHHDUser } from './hhd.models';
import { UserRole } from './hhd.constants';

interface HHDJwtPayload {
  id: string;
}

/**
 * HHD-specific JWT protect middleware.
 * Verifies the Bearer token, loads the HHD user and attaches it to req.hhdUser.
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
      decoded = jwt.verify(token, process.env.JWT_SECRET || '') as HHDJwtPayload;
    } catch (err) {
      logger.warn('[HHD Auth] JWT verification failed', { error: (err as Error).message });
      return next(new AppError('Not authorized to access this route', 401, 'AUTH_REQUIRED'));
    }

    const user = await HHDUser.findById(decoded.id).select('-password').lean<IHHDUser>();
    if (!user) {
      return next(new AppError('User not found', 404, 'NOT_FOUND'));
    }

    req.hhdUser = {
      id: (user._id as { toString(): string }).toString(),
      mobile: user.mobile,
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
