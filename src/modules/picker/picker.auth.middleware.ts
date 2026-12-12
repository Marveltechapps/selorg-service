import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { PickerUser } from './picker.models';
import { PICKER_JWT_SECRET, PICKER_TOKEN_AUDIENCE } from './picker.auth.service';
import { pickerConfig } from './picker.config';
import { ResponseFormatter } from '../../utils/response';

/**
 * Verifies a rider (picker) JWT and populates `req.pickerId` / `req.picker`.
 *
 * Two guarantees the rider contract depends on:
 *  - a token minted for another audience (admin, customer, HHD) can never
 *    authenticate here, even if its subject happens to collide with a picker id;
 *  - the token's `sid` must still match `PickerUser.sessionToken`, which is what
 *    makes logout and refresh invalidate outstanding tokens.
 */

export const PICKER_TOKEN_TYP = 'picker';

function sendAuthError(res: Response, status: number, appCode: string, message: string): void {
  res.status(status).json(ResponseFormatter.error(message, status, null, { appCode }));
}

function readToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  return token || null;
}

async function authenticatePickerInner(
  req: Request,
  res: Response,
  next: NextFunction,
  opts: { allowSuspended?: boolean } = {},
): Promise<void> {
  try {
    const token = readToken(req);
    if (!token) {
      sendAuthError(res, 401, 'AUTH_TOKEN_REQUIRED', 'Access token required.');
      return;
    }

    let decoded: jwt.JwtPayload;
    try {
      // Verified without an `audience` option so tokens minted before the claim
      // was introduced keep working; a *foreign* audience is rejected below.
      decoded = jwt.verify(token, PICKER_JWT_SECRET) as jwt.JwtPayload;
    } catch (err) {
      const message = (err as Error).name === 'TokenExpiredError' ? 'Token has expired.' : 'Invalid token.';
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', message);
      return;
    }

    const audiences = decoded.aud ? ([] as string[]).concat(decoded.aud as string | string[]) : [];
    if (audiences.length > 0 && !audiences.includes(PICKER_TOKEN_AUDIENCE)) {
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', 'This token is not valid for this app.');
      return;
    }
    // Reject tokens clearly minted for other audiences (shared JWT_SECRET environments).
    const typ = String(decoded.typ || decoded.tokenType || '').toLowerCase();
    const role = String(decoded.role || decoded.roleId || '').toLowerCase();
    if (
      (typ && typ !== PICKER_TOKEN_TYP) ||
      (role && !['picker', 'workforce_picker'].includes(role))
    ) {
      sendAuthError(res, 401, 'AUTH_WRONG_AUDIENCE', 'Token is not valid for the picker API.');
      return;
    }
    // Legacy picker tokens may omit typ/role — require sid (session) claim instead of admin email tokens.
    if (!typ && !role && decoded.email && !decoded.sid) {
      sendAuthError(res, 401, 'AUTH_WRONG_AUDIENCE', 'Token is not valid for the picker API.');
      return;
    }

    const userId = decoded.userId || decoded.sub || decoded.id;
    if (!userId || !/^[a-f\d]{24}$/i.test(String(userId))) {
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', 'Invalid token payload.');
      return;
    }

    // Phase 28: load profile/go-online fields in the same auth read so handlers can
    // reuse `req.pickerDoc` instead of a second PickerUser.findById on the primary.
    const user = (await PickerUser.findById(userId)
      .select(
        [
          '_id',
          'sessionToken',
          'status',
          'deliveryMode',
          'vehicleType',
          'vehicleRegistrationNumber',
          'currentLocationId',
          'activeShiftId',
          'isOnline',
          'onlineSince',
          'workforceRole',
          'isAppReviewDemo',
          'uniqueId',
          'name',
          'email',
          'phone',
          'phoneIsPlaceholder',
          'photoUri',
          'totalTrips',
          'onTimeDeliveries',
          'lateDeliveries',
          'ratingSum',
          'ratingCount',
          'createdAt',
          'loginMethod',
          'dob',
          'gender',
          'altPhone',
          'address',
          'city',
          'pincode',
          'emergencyContact',
          'upiId',
          'upiPayoutVerificationStatus',
          'upiPayoutRejectionReason',
          'upiPayoutSubmittedAt',
        ].join(' '),
      )
      .lean()) as any;
    if (!user) {
      sendAuthError(res, 401, 'AUTH_USER_NOT_FOUND', 'User not found.');
      return;
    }

    // Tokens minted with `sid` are bound to PickerUser.sessionToken. Logout clears
    // sessionToken to null — treat missing/mismatched session as expired so the
    // old JWT cannot keep authenticating after logout/refresh rotation.
    if (decoded.sid) {
      if (!user.sessionToken || decoded.sid !== user.sessionToken) {
        sendAuthError(res, 401, 'AUTH_SESSION_EXPIRED', 'Session expired. Please log in again.');
        return;
      }
    } else if (user.sessionToken) {
      // Token without sid while a session exists → force re-login (old unsigned tokens).
      sendAuthError(res, 401, 'AUTH_SESSION_EXPIRED', 'Session expired. Please log in again.');
      return;
    }

    if (user.status === 'SUSPENDED' && !opts.allowSuspended) {
      sendAuthError(res, 403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended.');
      return;
    }

    req.pickerId = String(user._id);
    req.picker = {
      id: String(user._id),
      status: user.status,
      deliveryMode: user.deliveryMode || 'standard',
      vehicleType: user.vehicleType || null,
      currentLocationId: user.currentLocationId ?? null,
      activeShiftId: user.activeShiftId ? String(user.activeShiftId) : null,
      isOnline: Boolean(user.isOnline),
      onlineSince: user.onlineSince ? new Date(user.onlineSince).toISOString() : null,
      workforceRole: user.workforceRole === 'picker' || user.workforceRole === 'rider' ? user.workforceRole : null,
      isAppReviewDemo: user.isAppReviewDemo === true,
    };
    req.pickerDoc = user;
    next();
  } catch (error) {
    next(error);
  }
}

export async function authenticatePicker(req: Request, res: Response, next: NextFunction): Promise<void> {
  return authenticatePickerInner(req, res, next);
}

/** Lets `/onboarding/state` return `SUSPENDED` so the status gate can render. */
export async function authenticatePickerAllowSuspended(req: Request, res: Response, next: NextFunction): Promise<void> {
  return authenticatePickerInner(req, res, next, { allowSuspended: true });
}

/**
 * Middleware for the /auth/refresh endpoint only.
 * Accepts expired JWTs (ignoreExpiration) so a token that expired while the
 * app was backgrounded can still be refreshed — the signature + sid check
 * against the DB still provides the same security guarantee. Session age is a
 * sliding window from `sessionStartedAt` (reset on each successful login/refresh).
 */
export async function authenticatePickerForRefresh(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = readToken(req);
    if (!token) {
      sendAuthError(res, 401, 'AUTH_TOKEN_REQUIRED', 'Access token required.');
      return;
    }

    let decoded: jwt.JwtPayload;
    try {
      decoded = jwt.verify(token, PICKER_JWT_SECRET, { ignoreExpiration: true }) as jwt.JwtPayload;
    } catch {
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', 'Invalid token.');
      return;
    }

    const audiences = decoded.aud ? ([] as string[]).concat(decoded.aud as string | string[]) : [];
    if (audiences.length > 0 && !audiences.includes(PICKER_TOKEN_AUDIENCE)) {
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', 'This token is not valid for this app.');
      return;
    }

    const typ = String(decoded.typ || decoded.tokenType || '').toLowerCase();
    const role = String(decoded.role || decoded.roleId || '').toLowerCase();
    if (
      (typ && typ !== PICKER_TOKEN_TYP) ||
      (role && !['picker', 'workforce_picker'].includes(role))
    ) {
      sendAuthError(res, 401, 'AUTH_WRONG_AUDIENCE', 'Token is not valid for the picker API.');
      return;
    }
    if (!typ && !role && decoded.email && !decoded.sid) {
      sendAuthError(res, 401, 'AUTH_WRONG_AUDIENCE', 'Token is not valid for the picker API.');
      return;
    }

    const userId = decoded.userId || decoded.sub || decoded.id;
    if (!userId || !/^[a-f\d]{24}$/i.test(String(userId))) {
      sendAuthError(res, 401, 'AUTH_TOKEN_INVALID', 'Invalid token payload.');
      return;
    }

    const user = (await PickerUser.findById(userId)
      .select('_id sessionToken sessionStartedAt status deliveryMode vehicleType currentLocationId activeShiftId isOnline workforceRole isAppReviewDemo')
      .lean()) as any;
    if (!user) {
      sendAuthError(res, 401, 'AUTH_USER_NOT_FOUND', 'User not found.');
      return;
    }

    if (decoded.sid) {
      if (!user.sessionToken || decoded.sid !== user.sessionToken) {
        sendAuthError(res, 401, 'AUTH_SESSION_EXPIRED', 'Session expired. Please log in again.');
        return;
      }
    } else if (user.sessionToken) {
      sendAuthError(res, 401, 'AUTH_SESSION_EXPIRED', 'Session expired. Please log in again.');
      return;
    }

    // Sliding max age since last login/refresh (sessionStartedAt); fall back to JWT iat for legacy rows.
    const startedMs = user.sessionStartedAt
      ? new Date(user.sessionStartedAt).getTime()
      : typeof decoded.iat === 'number'
        ? decoded.iat * 1000
        : NaN;
    const maxAgeMs = pickerConfig.sessionMaxAgeDays * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(startedMs) || Date.now() - startedMs > maxAgeMs) {
      sendAuthError(res, 401, 'AUTH_SESSION_EXPIRED', 'Session expired. Please log in again.');
      return;
    }

    req.pickerId = String(user._id);
    req.picker = {
      id: String(user._id),
      status: user.status,
      deliveryMode: user.deliveryMode || 'standard',
      vehicleType: user.vehicleType || null,
      currentLocationId: user.currentLocationId ?? null,
      activeShiftId: user.activeShiftId ? String(user.activeShiftId) : null,
      isOnline: Boolean(user.isOnline),
      workforceRole: user.workforceRole === 'picker' || user.workforceRole === 'rider' ? user.workforceRole : null,
      isAppReviewDemo: user.isAppReviewDemo === true,
    };
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Additionally requires an approved account. Used by the operational endpoints
 * (orders, bulk, cash, shifts) which a rider still in onboarding must not reach —
 * `authenticatePicker` alone deliberately admits `PENDING` riders so they can
 * complete onboarding and read their own profile.
 */
export function requireActivePicker(req: Request, res: Response, next: NextFunction): void {
  const status = req.picker?.status;
  if (status === 'ACTIVE') {
    next();
    return;
  }
  if (status === 'REJECTED') {
    sendAuthError(res, 403, 'ACCOUNT_REJECTED', 'Your application was not approved.');
    return;
  }
  if (status === 'BLOCKED' || status === 'INACTIVE') {
    sendAuthError(res, 403, 'ACCOUNT_INACTIVE', 'Your account is inactive. Please contact your hub manager.');
    return;
  }
  if (status === 'DELETION_PENDING') {
    sendAuthError(res, 403, 'ACCOUNT_DELETION_PENDING', 'Your account is scheduled for deletion.');
    return;
  }
  sendAuthError(res, 403, 'ONBOARDING_INCOMPLETE', 'Complete your onboarding before taking deliveries.');
}

/**
 * Delivery routes are for accounts stored as riders. The client header is not
 * a role: any app can send it.
 *
 * Legacy accounts may omit `workforceRole` (null/undefined). Offer broadcast and
 * `acceptOrder` already treat those as riders; only an explicit `picker` role is
 * blocked here so notifications and API access stay aligned.
 */
export function requireRider(req: Request, res: Response, next: NextFunction): void {
  if (req.picker?.workforceRole === 'picker') {
    sendAuthError(res, 403, 'ROLE_MISMATCH', 'Only rider accounts can take deliveries.');
    return;
  }
  next();
}

/**
 * Floor / workforce-picker-only routes. Riders must not hit picker-exclusive
 * surfaces; dark-store packing itself lives under `/api/v1/hhd`.
 */
export function requirePicker(req: Request, res: Response, next: NextFunction): void {
  if (req.picker?.workforceRole !== 'picker') {
    sendAuthError(res, 403, 'ROLE_MISMATCH', 'Only picker accounts can access this resource.');
    return;
  }
  next();
}
