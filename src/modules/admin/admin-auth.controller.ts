import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import * as authService from './admin-auth.service';
import type { AdminLoginInput, ChangePasswordInput, UpdateProfileInput } from './admin.validation';
import { locationsForKeys, toScopeKey } from '../locations/location-registry.service';
import { AdminDirectoryUser } from './admin-directory.model';
import { claimPublicId } from '../../utils/publicUserId';
import { canonicalRoleKey, roleDefinition, visibleModules } from '../../config/rbac';
import { customRoleName } from './rbac.service';
import * as otpLogin from './admin-otp-login.service';
import { parseOrThrow } from './worker-approval.service';
import { safeNotify } from '../admin-inbox/admin-inbox.service';

function requesterIp(req: Request): string | undefined {
  return req.ip || req.socket?.remoteAddress || String(req.headers['x-forwarded-for'] || '').split(',')[0]?.trim();
}

function notifyAuth(eventType: string, email: string, userId?: string): void {
  const masked = `${email.slice(0, 3)}***`;
  safeNotify({
    eventType,
    sourceService: 'admin-auth',
    entityId: (userId || email).toLowerCase(),
    subjectUserId: userId,
    subjectEmail: email,
    idempotencyKey: `${eventType}:${email.toLowerCase()}:${Math.floor(Date.now() / 60000)}`,
    message: eventType === 'LOGIN_SUCCESS'
      ? `Dashboard sign-in for ${masked}`
      : eventType === 'LOGOUT'
        ? `Dashboard sign-out for ${masked}`
        : eventType === 'ACCOUNT_LOCKED'
          ? `Account locked after repeated failed sign-ins for ${masked}`
          : `Failed dashboard sign-in for ${masked}`,
  });
}

export async function login(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, password, role } = req.body as AdminLoginInput;

    const lockStatus = authService.checkLockout(email);
    if (lockStatus.locked) {
      notifyAuth('ACCOUNT_LOCKED', email);
      throw new AppError('Too many failed login attempts. Please try again later.', 429, 'LOGIN_LOCKED', {
        retryAfterSeconds: lockStatus.retryAfterSeconds,
      });
    }

    // No role in the payload means "authenticate against this account's own role".
    const result = await authService.login(email, password, role || '');
    if (!result) {
      const attempts = authService.recordFailedLogin(email);
      const locked = authService.checkLockout(email).locked;
      notifyAuth(locked ? 'ACCOUNT_LOCKED' : attempts >= 3 ? 'LOGIN_FAILED_MULTIPLE' : 'LOGIN_FAILED', email);
      await authService.logAuthEvent({
        action: 'login_failure',
        details: { email: `${email.slice(0, 3)}***`, role: role || '(unspecified)' },
        ip: requesterIp(req),
        userAgent: req.get('user-agent'),
      });
      res.status(401).json(ResponseFormatter.error('Invalid credentials. Please check your email and password.', 401));
      return;
    }

    authService.clearLoginAttempts(email);
    const signedInId = (result.user as { _id?: { toString(): string } | string })._id;
    const userId = signedInId ? String(signedInId) : undefined;
    notifyAuth('LOGIN_SUCCESS', String(result.user.email || email), userId);
    await authService.logAuthEvent({
      action: 'login_success',
      userId: (result.user as { _id?: string })._id?.toString(),
      details: { email: result.user.email, role: result.user.role },
      ip: requesterIp(req),
      userAgent: req.get('user-agent'),
    });

    setSessionCookie(res, result.token);
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

function setSessionCookie(res: Response, token: string): void {
  const isProduction = process.env.NODE_ENV === 'production';
  res.cookie('selorg_admin_token', token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'strict' : 'lax',
    maxAge: 24 * 60 * 60 * 1000, // 1 day
    path: '/',
  });
}

function metaOf(req: Request) {
  return { ip: requesterIp(req), userAgent: req.get('user-agent') || undefined };
}

export async function sendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(otpLogin.sendOtpSchema, req.body ?? {});
    const data = await otpLogin.sendLoginOtp(input, metaOf(req));
    res.status(200).json(ResponseFormatter.success(data, 'If this number is registered, a 4-digit code is on its way.'));
  } catch (err) {
    next(err);
  }
}

export async function resendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(otpLogin.resendOtpSchema, req.body ?? {});
    res.status(200).json(ResponseFormatter.success(await otpLogin.resendLoginOtp(input, metaOf(req)), 'A new code is on its way.'));
  } catch (err) {
    next(err);
  }
}

export async function verifyOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(otpLogin.verifyOtpSchema, req.body ?? {});
    const result = await otpLogin.verifyLoginOtp(input, metaOf(req));
    setSessionCookie(res, result.token);
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

export async function logout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const cookieToken = (req.cookies as Record<string, string | undefined>)?.selorg_admin_token;
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;
    const token = cookieToken || bearerToken;
    await authService.logout(token);
    if (token) {
      const payload = jwt.decode(token) as { userId?: string; email?: string } | null;
      if (payload?.email) notifyAuth('LOGOUT', payload.email, payload.userId);
    }

    const isProduction = process.env.NODE_ENV === 'production';
    res.clearCookie('selorg_admin_token', {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'strict' : 'lax',
      path: '/',
    });

    res.status(200).json(ResponseFormatter.success(null, 'Logged out successfully.'));
  } catch (err) {
    next(err);
  }
}

/**
 * The authenticated identity, its permissions and its location scope.
 *
 * The dashboard calls this after login and on every app mount so role and scope come from the
 * signed token rather than from `localStorage`, where a user could edit them. `locations`
 * resolves the scope's keys to display names where the registry knows them; keys it does not
 * know are still returned, since scope keys are the operational values and need not exist in
 * the registry to be valid.
 */
export async function me(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = req.user!;
    const scope = user.scope;
    const keys = [...scope.warehouseKeys, ...scope.storeIds];
    const known = await locationsForKeys(keys);

    const locations = keys.map((key) => {
      const hit = known.find((l) => toScopeKey(l.key) === toScopeKey(key));
      return {
        key,
        code: hit?.code ?? key,
        name: hit?.name ?? key,
        type: hit?.type ?? (scope.warehouseKeys.includes(key) ? 'warehouse' : 'darkstore'),
      };
    });

    let uniqueId = '';
    let name = user.name;
    let phone = '';
    if (user.email) {
      const directory = await AdminDirectoryUser.findOne({ email: user.email.toLowerCase() }).select('_id uniqueId name metadata').lean();
      if (directory) {
        uniqueId = directory.uniqueId || (await claimPublicId(AdminDirectoryUser, directory._id, 'USR'));
        name = directory.name || name;
        const stored = (directory.metadata as Record<string, unknown> | undefined)?.phone;
        phone = typeof stored === 'string' ? stored : '';
      }
    }

    const roleKey = canonicalRoleKey(user.role);

    res.json(
      ResponseFormatter.success({
        user: {
          id: user.userId,
          email: user.email,
          name,
          phone,
          role: user.role,
          roleKey,
          roleName: customRoleName(user.customRoleId) ?? (roleKey ? roleDefinition(roleKey).name : null),
          customRoleId: user.customRoleId ?? null,
          roleId: user.roleId,
          uniqueId,
        },
        permissions: user.permissions,
        modules: visibleModules(user.permissions),
        scope,
        locations,
      }),
    );
  } catch (err) {
    next(err);
  }
}

function selfActor(req: Request): authService.SelfActor {
  const user = req.user!;
  if (!user.email) throw AppError.unauthorized('Your session is no longer valid. Please sign in again.');
  return { userId: user.userId, email: user.email, ip: requesterIp(req), userAgent: req.get('user-agent') };
}

export async function getProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await authService.getProfile(selfActor(req))));
  } catch (err) {
    next(err);
  }
}

export async function updateProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const profile = await authService.updateProfile(selfActor(req), req.body as UpdateProfileInput);
    res.json(ResponseFormatter.success(profile, 'Profile updated'));
  } catch (err) {
    next(err);
  }
}

export async function changePassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await authService.changePassword(selfActor(req), req.body as ChangePasswordInput);
    res.json(ResponseFormatter.success(null, 'Password changed'));
  } catch (err) {
    next(err);
  }
}
