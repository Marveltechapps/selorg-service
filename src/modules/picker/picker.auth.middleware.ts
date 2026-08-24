import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { PickerUser } from './picker.models';

const JWT_SECRET = process.env.JWT_SECRET || 'picker-app-secret-change-in-production';

function sendAuthError(res: Response, status: number, code: string, message: string) {
  res.status(status).json({ success: false, error: { code, message } });
}

export async function authenticatePicker(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      sendAuthError(res, 401, 'AUTH_TOKEN_REQUIRED', 'Access token required.');
      return;
    }

    const token = authHeader.split(' ')[1];
    let decoded: jwt.JwtPayload;
    try {
      decoded = jwt.verify(token, JWT_SECRET) as jwt.JwtPayload;
    } catch (err) {
      const message = (err as Error).name === 'TokenExpiredError' ? 'Token has expired.' : 'Invalid token.';
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', message);
      return;
    }

    const userId = decoded.userId || decoded.sub || decoded.id;
    if (!userId) {
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', 'Invalid token payload.');
      return;
    }

    const user = await PickerUser.findById(userId).select('_id sessionToken status').lean() as any;
    if (!user) {
      sendAuthError(res, 401, 'AUTH_USER_NOT_FOUND', 'User not found.');
      return;
    }

    if (decoded.sid && user.sessionToken && decoded.sid !== user.sessionToken) {
      sendAuthError(res, 401, 'AUTH_SESSION_EXPIRED', 'Session expired. Please log in again.');
      return;
    }

    if (user.status === 'SUSPENDED') {
      sendAuthError(res, 403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended.');
      return;
    }

    (req as Request & { pickerId?: string }).pickerId = String(user._id);
    next();
  } catch (error) {
    next(error);
  }
}
