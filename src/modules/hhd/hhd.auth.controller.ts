import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { ResponseFormatter } from '../../utils/response';
import { generateOtp } from '../../utils/auth';
import {
  assertOtpDailySendAllowed,
  assertOtpDailyVerifyAllowed,
  assertOtpSendAllowed,
  assertOtpVerifyAllowed,
} from '../auth/otp-rate-limit';
import {
  awaitOtpDelivery,
  deliverOtpToEmail,
  deliverOtpToPhone,
} from '../../services/otpDelivery.service';
import { HHDUser, HHDRefreshToken } from './hhd.models';
import { emitOpsUpdate } from '../../services/realtime.service';
import { PickerUser } from '../picker/picker.models';
import {
  createOTP,
  ensureCanSendOtp,
  verifyOTP,
  hashToken,
  generateRefreshToken,
  OtpChannel,
} from './hhd.otp.service';
import { mapUserView } from './hhd.mappers';
import {
  assertApprovedHhdUserOwnsMobile,
  evaluateHhdStagingTestOtpGate,
} from './hhd.staging-test-otp';
import {
  APP_REVIEW_OTP,
  APP_REVIEW_PICKER_PHONE,
  isAppReviewHhdPhone,
  isAppReviewWorkforcePhone,
} from '../app-review/app-review.identity';
import { getBrand } from '../../config/brand';

type VerifiedIdentity = { channel: OtpChannel; identifier: string };

/**
 * Links the picker whose phone or email was just proved by OTP.
 * An existing link is never overwritten, and profile fields are not consulted.
 */
async function linkPickerAccountOnHsdLogin(
  user: { _id: unknown; name?: string | null; save?: () => Promise<unknown> },
  verified: VerifiedIdentity,
): Promise<void> {
  try {
    const picker = await findActivePicker(verified);
    if (!picker) return;
    const linkedTo = picker.hhdUserId ? String(picker.hhdUserId) : '';
    if (linkedTo && linkedTo !== String(user._id)) return;
    if (!linkedTo) {
      await PickerUser.updateOne(
        { _id: picker._id, $or: [{ hhdUserId: null }, { hhdUserId: { $exists: false } }] },
        { $set: { hhdUserId: user._id } },
      );
    }
    if (!user.name && picker.name && user.save) {
      user.name = picker.name;
      await user.save();
    }
  } catch (err) {
    logger.warn('[HHD auth] picker account link failed', { error: (err as Error).message });
  }
}

async function findActivePicker(verified: VerifiedIdentity): Promise<{ _id: unknown; name?: string; hhdUserId?: unknown } | null> {
  if (verified.channel === 'sms' && isAppReviewHhdPhone(verified.identifier)) {
    return PickerUser.findOne({
      phone: APP_REVIEW_PICKER_PHONE,
      isAppReviewDemo: true,
      workforceRole: 'picker',
      status: 'ACTIVE',
    })
      .select('_id name hhdUserId')
      .lean() as Promise<{ _id: unknown; name?: string; hhdUserId?: unknown } | null>;
  }
  const clause =
    verified.channel === 'sms'
      ? { $or: [{ phone: verified.identifier }, { phone: { $regex: `${verified.identifier}$` } }] }
      : { email: verified.identifier };
  return PickerUser.findOne({
    ...clause,
    workforceRole: { $ne: 'rider' },
    status: 'ACTIVE',
  })
    .select('_id name hhdUserId')
    .lean() as Promise<{ _id: unknown; name?: string; hhdUserId?: unknown } | null>;
}

/**
 * An existing handheld account may sign in. A brand-new account is created only
 * for an active picker who is not already linked to a different handheld.
 */
async function resolveHhdUser(verified: VerifiedIdentity) {
  const existing =
    verified.channel === 'sms'
      ? await HHDUser.findOne({ mobile: verified.identifier })
      : await HHDUser.findOne({ email: verified.identifier });
  if (existing) return existing;

  const picker = await findActivePicker(verified);
  if (!picker) return null;

  if (picker.hhdUserId) {
    const linked = await HHDUser.findById(picker.hhdUserId);
    if (!linked || linked.isActive === false) return null;
    const same =
      verified.channel === 'sms'
        ? normalizeMobile(String(linked.mobile || '')) === verified.identifier
        : String(linked.email || '').trim().toLowerCase() === verified.identifier;
    if (same) return linked;
    // Email OTP already proved ownership of the picker linked to this handheld.
    // Phone-only HHD profiles need the verified email persisted so email login works.
    if (verified.channel === 'email' && !String(linked.email || '').trim()) {
      linked.email = verified.identifier;
      await linked.save();
      return linked;
    }
    return null;
  }

  const created = await HHDUser.create(
    verified.channel === 'sms'
      ? { mobile: verified.identifier, name: picker.name || undefined, isActive: true }
      : { email: verified.identifier, name: picker.name || undefined, isActive: true },
  );
  await PickerUser.updateOne(
    { _id: picker._id, $or: [{ hhdUserId: null }, { hhdUserId: { $exists: false } }] },
    { $set: { hhdUserId: created._id } },
  );
  return created;
}

const REFRESH_TTL_DAYS = Math.max(1, parseInt(process.env.HHD_REFRESH_EXPIRE_DAYS || '30', 10));
const ACCESS_EXPIRE_SECONDS = (() => {
  const raw = process.env.JWT_EXPIRE || '7d';
  if (raw.endsWith('d')) return parseInt(raw, 10) * 24 * 60 * 60;
  if (raw.endsWith('h')) return parseInt(raw, 10) * 60 * 60;
  if (raw.endsWith('m')) return parseInt(raw, 10) * 60;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : 7 * 24 * 60 * 60;
})();
const OTP_EXPIRE_MINUTES = Math.max(
  1,
  Math.min(30, parseInt(process.env.OTP_EXPIRE_MINUTES || '5', 10)),
);
const IS_NON_PRODUCTION = process.env.NODE_ENV !== 'production';
const HHD_APP_NAME = process.env.HHD_APP_NAME || getBrand().appNames.hhd;

function logDevOtp(target: string, channel: string, otp: string): void {
  if (IS_NON_PRODUCTION) {
    logger.info(`[DEV] ${HHD_APP_NAME} OTP for ${target} (${channel}): ${otp}`);
  }
}

function hhdEmailFrom(): string | undefined {
  return (
    process.env.HHD_EMAIL_FROM ||
    process.env.PICKER_EMAIL_FROM ||
    process.env.EMAIL_FROM ||
    undefined
  );
}

function normalizeMobile(raw: string): string {
  return String(raw).replace(/\D/g, '').slice(-10);
}

function isValidMobile(mobile: string): boolean {
  return /^[6-9]\d{9}$/.test(mobile) && !/^0+$/.test(mobile);
}

function isValidEmail(email: string): boolean {
  return /.+@.+\..+/.test(email) && email.length <= 60;
}

async function issueTokens(user: InstanceType<typeof HHDUser>, deviceId?: string) {
  const token = user.getSignedJwtToken();
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + REFRESH_TTL_DAYS);

  await HHDRefreshToken.create({
    userId: user._id,
    tokenHash: hashToken(refreshToken),
    deviceId: deviceId || user.deviceId,
    expiresAt,
  });

  return { token, refreshToken, expiresInSeconds: ACCESS_EXPIRE_SECONDS };
}

/**
 * POST /auth/send-otp
 * Body: { phone?, mobile?, mobileNumber?, email?, preferredChannel? }
 * Phone OTP uses the same SMS/WhatsApp providers as the picker app.
 */
export async function sendOTP(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { mobile, mobileNumber, phone, email, preferredChannel } = req.body as {
      mobile?: string;
      mobileNumber?: string;
      phone?: string;
      email?: string;
      preferredChannel?: string;
    };

    const mobileRaw = (mobile || mobileNumber || phone || '').trim();
    const emailRaw = (email || '').trim().toLowerCase();

    if (!mobileRaw && !emailRaw) {
      return next(new AppError('Please provide a mobile number or email', 400, 'VALIDATION_ERROR'));
    }
    if (mobileRaw && emailRaw) {
      return next(
        new AppError('Provide exactly one of mobile or email', 400, 'VALIDATION_ERROR'),
      );
    }

    let identifier: string;
    let channel: OtpChannel;
    let responseIdentity: Record<string, unknown>;
    const preferred = String(preferredChannel || 'sms').toLowerCase();

    if (mobileRaw) {
      const normalizedMobile = normalizeMobile(mobileRaw);
      if (!isValidMobile(normalizedMobile)) {
        return next(
          new AppError(
            'Please provide a valid 10-digit mobile number starting with 6–9',
            400,
            'VALIDATION_ERROR',
          ),
        );
      }
      identifier = normalizedMobile;
      channel = 'sms';
      responseIdentity = { mobile: normalizedMobile, phone: normalizedMobile };
    } else {
      if (!isValidEmail(emailRaw)) {
        return next(new AppError('Please provide a valid email address', 400, 'VALIDATION_ERROR'));
      }
      identifier = emailRaw;
      channel = 'email';
      responseIdentity = { email: emailRaw };
    }

    // Email login: reject unknown identities before generating/sending OTP.
    // Phone path keeps existing staging / create-on-verify behaviour.
    if (channel === 'email') {
      const existing =
        (await HHDUser.findOne({ email: identifier }).select('_id isActive').lean()) ||
        (await findActivePicker({ channel: 'email', identifier }));
      if (!existing) {
        return next(
          new AppError(
            'No handheld account exists for this email. Ask a supervisor to create one.',
            404,
            'ACCOUNT_NOT_FOUND',
          ),
        );
      }
      if ('isActive' in existing && existing.isActive === false) {
        return next(new AppError('User account is inactive', 403, 'USER_INACTIVE'));
      }
    }

    const deliveryChannel = channel === 'email' ? 'email' : preferred === 'whatsapp' ? 'whatsapp' : 'sms';
    if (channel === 'sms' && isAppReviewWorkforcePhone(identifier)) {
      return next(new AppError('This number signs in on the Picker or Rider app.', 404, 'ACCOUNT_NOT_FOUND'));
    }
    const reviewOtp = channel === 'sms' && isAppReviewHhdPhone(identifier) ? APP_REVIEW_OTP : null;
    if (reviewOtp) {
      try {
        const { ensureAppReviewDemo } = await import('../app-review/app-review.seed');
        await ensureAppReviewDemo();
        await createOTP(identifier, channel, reviewOtp, { skipRateLimit: true });
      } catch (e) {
        if (e instanceof AppError) return next(e);
        logger.error('[HHD Auth] app review OTP was not stored', { error: (e as Error).message });
        return next(new AppError('Review sign-in is temporarily unavailable. Please try again.', 503, 'APP_REVIEW_UNAVAILABLE'));
      }
      logger.info('[HHD Auth] app review OTP stored without SMS', {
        identifierMasked: `${identifier.slice(0, 2)}******${identifier.slice(-2)}`,
      });
      res.status(200).json(
        ResponseFormatter.success(
          {
            ...responseIdentity,
            channel: 'sms',
            deliveryStatus: 'sent',
            expiresInSeconds: OTP_EXPIRE_MINUTES * 60,
          },
          'OTP sent successfully',
        ),
      );
      return;
    }
    const stagingGate = channel === 'sms' ? evaluateHhdStagingTestOtpGate(identifier) : { ok: false as const, reason: 'email_unsupported' };
    const otp = stagingGate.ok ? stagingGate.otp : generateOtp(4);

    try {
      await ensureCanSendOtp(identifier);
      // The store Wi-Fi is shared. Count this phone, not the network address.
      await assertOtpSendAllowed(identifier);
      await assertOtpDailySendAllowed(identifier);
    } catch (e) {
      if (e instanceof AppError) return next(e);
      return next(new AppError('Unable to send OTP. Please try again.', 500, 'OTP_RATE_CHECK_FAILED'));
    }

    // Staging fixed-OTP path: store OTP without SMS/email provider (operator-approved only).
    // Bound to APPROVED_HHD_TEST_USER_ID + DB-owned mobile; never returns OTP in the body.
    if (stagingGate.ok) {
      const ownership = await assertApprovedHhdUserOwnsMobile(stagingGate.userId, identifier);
      if (!ownership.ok) {
        logger.warn('[HHD Auth] staging test OTP rejected by ownership gate', {
          reason: ownership.reason,
          identifierMasked: `${identifier.slice(0, 2)}******${identifier.slice(-2)}`,
        });
        return next(
          new AppError(
            'Staging HHD test OTP is not authorized for this account.',
            403,
            'HHD_TEST_OTP_FORBIDDEN',
          ),
        );
      }
      try {
        await createOTP(identifier, channel, otp);
      } catch (e) {
        if (e instanceof AppError) return next(e);
        return next(new AppError('Failed to store OTP', 500, 'OTP_STORE_FAILED'));
      }
      logger.info('[HHD Auth] staging test OTP issued without SMS provider', {
        identifierMasked: `${identifier.slice(0, 2)}******${identifier.slice(-2)}`,
        userId: stagingGate.userId,
      });
      res.status(200).json(
        ResponseFormatter.success(
          {
            ...responseIdentity,
            channel: 'staging_test',
            deliveryStatus: 'staging_test',
            expiresInSeconds: OTP_EXPIRE_MINUTES * 60,
          },
          'OTP sent successfully',
        ),
      );
      return;
    }

    logDevOtp(identifier, deliveryChannel, otp);

    const delivery =
      channel === 'email'
        ? await awaitOtpDelivery('HHD Email OTP', identifier, () =>
            deliverOtpToEmail({
              email: identifier,
              otp,
              expiresInMinutes: OTP_EXPIRE_MINUTES,
              appName: HHD_APP_NAME,
              from: hhdEmailFrom(),
              template: 'hsd',
            }),
          )
        : await awaitOtpDelivery(`HHD ${deliveryChannel.toUpperCase()} OTP`, identifier, () =>
            deliverOtpToPhone(identifier, otp, deliveryChannel, OTP_EXPIRE_MINUTES),
          );

    if (!delivery.sent) {
      logger.error('[HHD Auth] OTP delivery failed', {
        identifier,
        channel: deliveryChannel,
        errorCode: delivery.errorCode,
        provider: delivery.provider,
        message: delivery.message,
      });
      return next(
        new AppError(
          delivery.message || 'Unable to send OTP. Please try again.',
          502,
          delivery.errorCode || 'OTP_PROVIDER_ERROR',
        ),
      );
    }

    try {
      await createOTP(identifier, channel, otp);
    } catch (e) {
      if (e instanceof AppError) return next(e);
      return next(new AppError('Failed to store OTP', 500, 'OTP_STORE_FAILED'));
    }

    res.status(200).json(
      ResponseFormatter.success(
        {
          ...responseIdentity,
          channel: delivery.channel || deliveryChannel,
          deliveryStatus: 'sent',
          expiresInSeconds: OTP_EXPIRE_MINUTES * 60,
        },
        'OTP sent successfully',
      ),
    );
  } catch (error) {
    next(error);
  }
}

/**
 * POST /auth/resend-otp
 */
export async function resendOTP(req: Request, res: Response, next: NextFunction): Promise<void> {
  return sendOTP(req, res, next);
}

/**
 * POST /auth/verify-otp
 * Body: { mobile?, email?, otp, deviceId? }
 */
export async function verifyOTPHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const {
      mobile,
      mobileNumber,
      phone,
      email,
      otp,
      enteredOTP,
      deviceId,
    } = req.body as {
      mobile?: string;
      mobileNumber?: string;
      phone?: string;
      email?: string;
      otp?: string;
      enteredOTP?: string;
      deviceId?: string;
    };

    const mobileRaw = (mobile || mobileNumber || phone || '').trim();
    const emailRaw = (email || '').trim().toLowerCase();
    const otpParam = otp || enteredOTP;

    if (!mobileRaw && !emailRaw) {
      return next(new AppError('Please provide mobile number or email', 400, 'VALIDATION_ERROR'));
    }
    if (!otpParam) {
      return next(new AppError('Please provide OTP', 400, 'VALIDATION_ERROR'));
    }

    const normalizedOtp = String(otpParam).trim();
    if (!/^\d{4}$/.test(normalizedOtp)) {
      return next(
        new AppError('Invalid OTP format. Please enter a 4-digit code.', 400, 'VALIDATION_ERROR'),
      );
    }

    let identifier: string;
    let channel: OtpChannel;

    if (mobileRaw) {
      const normalizedMobile = normalizeMobile(mobileRaw);
      if (!isValidMobile(normalizedMobile)) {
        return next(
          new AppError(
            'Please provide a valid 10-digit mobile number starting with 6–9',
            400,
            'VALIDATION_ERROR',
          ),
        );
      }
      identifier = normalizedMobile;
      channel = 'sms';
    } else {
      if (!isValidEmail(emailRaw)) {
        return next(new AppError('Please provide a valid email address', 400, 'VALIDATION_ERROR'));
      }
      identifier = emailRaw;
      channel = 'email';
    }

    if (channel === 'sms' && isAppReviewWorkforcePhone(identifier)) {
      return next(new AppError('This number signs in on the Picker or Rider app.', 404, 'ACCOUNT_NOT_FOUND'));
    }
    if (!(channel === 'sms' && isAppReviewHhdPhone(identifier))) {
      try {
        await assertOtpVerifyAllowed(identifier);
        await assertOtpDailyVerifyAllowed(identifier);
      } catch (e) {
        if (e instanceof AppError) return next(e);
        return next(new AppError('Unable to verify OTP. Please try again.', 500, 'OTP_RATE_CHECK_FAILED'));
      }
    }

    let isValid: boolean;
    try {
      isValid = await Promise.race([
        verifyOTP(identifier, normalizedOtp),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error('OTP verification timeout')), 10000),
        ),
      ]);
    } catch (verifyError) {
      if (verifyError instanceof AppError) {
        return next(verifyError);
      }
      const msg = (verifyError as Error).message;
      const errMessage =
        msg.includes('timeout') || msg.includes('Database')
          ? 'Service temporarily unavailable. Please try again in a moment.'
          : 'Failed to verify OTP. Please try again.';
      return next(new AppError(errMessage, 500, 'OTP_VERIFY_FAILED'));
    }

    if (!isValid) {
      return next(new AppError('Invalid or expired OTP. Please try again.', 400, 'OTP_INVALID'));
    }

    const user = await resolveHhdUser({ channel, identifier });
    if (!user) {
      return next(
        new AppError(
          channel === 'email'
            ? 'No handheld account exists for this email. Ask a supervisor to create one.'
            : 'No handheld account exists for this number. Ask a supervisor to create one.',
          403,
          'ACCOUNT_NOT_FOUND',
        ),
      );
    }

    if (user.isActive === false) {
      return next(new AppError('User account is inactive', 403, 'USER_INACTIVE'));
    }

    user.lastLogin = new Date();
    if (deviceId) user.deviceId = deviceId;
    user.sessionToken = randomUUID();
    await user.save();
    emitOpsUpdate('darkstore', { event: 'handheld_online' });
    await linkPickerAccountOnHsdLogin(user as never, { channel, identifier });

    const tokens = await issueTokens(user, deviceId);

    res.status(200).json(
      ResponseFormatter.success(
        {
          token: tokens.token,
          refreshToken: tokens.refreshToken,
          expiresInSeconds: tokens.expiresInSeconds,
          user: {
            id: (user._id as { toString(): string }).toString(),
            mobile: user.mobile || null,
            name: user.name || null,
            role: user.role,
            email: user.email || null,
            warehouse: user.warehouse || null,
            deviceId: user.deviceId || null,
            isActive: user.isActive,
            lastLogin: user.lastLogin || null,
          },
        },
        'OTP verified successfully',
      ),
    );
  } catch (error) {
    next(error);
  }
}

/**
 * GET /auth/me
 */
export async function getMe(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    const user = await HHDUser.findById(userId).select('-password').lean();
    if (!user) {
      return next(new AppError('Session expired. Please sign in again.', 401, 'SESSION_EXPIRED'));
    }
    const { mapUserViewWithHub } = await import('./hhd.mappers');
    res.status(200).json(ResponseFormatter.success(await mapUserViewWithHub(user as never)));
  } catch (error) {
    next(error);
  }
}

/**
 * POST /auth/logout
 * Body: { refreshToken? }
 */
export async function logout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { refreshToken } = (req.body || {}) as { refreshToken?: string };
    if (refreshToken) {
      await HHDRefreshToken.updateOne(
        { tokenHash: hashToken(refreshToken), revokedAt: null },
        { $set: { revokedAt: new Date() } },
      );
    } else if (req.hhdUser?.id) {
      await HHDRefreshToken.updateMany(
        { userId: req.hhdUser.id, revokedAt: null },
        { $set: { revokedAt: new Date() } },
      );
    }
    if (req.hhdUser?.id) {
      await HHDUser.updateOne({ _id: req.hhdUser.id }, { $set: { sessionToken: null } });
      const { disconnectHhdSockets } = await import('../../realtime/orderRealtime');
      disconnectHhdSockets(req.hhdUser.id);
      emitOpsUpdate('darkstore', { event: 'handheld_offline' });
    }
    logger.info('[HHD Auth] User logged out', { userId: req.hhdUser?.id });
    res.status(200).json(ResponseFormatter.success(null, 'Logged out successfully'));
  } catch (error) {
    next(error);
  }
}

/**
 * POST /auth/refresh
 * Body: { refreshToken, deviceId? }
 */
export async function refreshSession(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { refreshToken, deviceId } = req.body as {
      refreshToken?: string;
      deviceId?: string;
    };

    if (!refreshToken) {
      return next(new AppError('refreshToken is required', 400, 'VALIDATION_ERROR'));
    }

    const tokenHash = hashToken(refreshToken);
    const now = new Date();
    const newRefresh = generateRefreshToken();
    const newHash = hashToken(newRefresh);
    // Claim the unused token in one write. A second refresh with the same token finds it already revoked.
    const stored = await HHDRefreshToken.findOneAndUpdate(
      { tokenHash, revokedAt: null, expiresAt: { $gt: now } },
      { $set: { revokedAt: now, replacedBy: newHash } },
      { new: false },
    );
    if (!stored) {
      const replayed = await HHDRefreshToken.findOne({ tokenHash }).select('userId revokedAt').lean();
      // Parallel refreshes present the same token once. Only a later reuse
      // (outside 30s) is treated as theft and ends every session for the user.
      const reusedAgo = replayed?.revokedAt ? now.getTime() - new Date(replayed.revokedAt).getTime() : 0;
      if (replayed?.revokedAt && reusedAgo > 30_000) {
        await HHDRefreshToken.updateMany(
          { userId: replayed.userId, revokedAt: null },
          { $set: { revokedAt: new Date() } },
        );
        await HHDUser.updateOne({ _id: replayed.userId }, { $set: { sessionToken: null } });
        const { disconnectHhdSockets } = await import('../../realtime/orderRealtime');
        disconnectHhdSockets(String(replayed.userId));
      }
      return next(new AppError('Invalid or expired refresh token', 401, 'REFRESH_TOKEN_INVALID'));
    }

    if (deviceId && stored.deviceId && stored.deviceId !== deviceId) {
      await HHDRefreshToken.updateMany(
        { userId: stored.userId, revokedAt: null },
        { $set: { revokedAt: new Date() } },
      );
      await HHDUser.updateOne({ _id: stored.userId }, { $set: { sessionToken: null } });
      const { disconnectHhdSockets } = await import('../../realtime/orderRealtime');
      disconnectHhdSockets(String(stored.userId));
      return next(new AppError('Invalid or expired refresh token', 401, 'REFRESH_TOKEN_INVALID'));
    }

    let user;
    try {
      user = await HHDUser.findById(stored.userId);
    } catch (lookupError) {
      await HHDRefreshToken.updateOne({ _id: stored._id }, { $set: { revokedAt: null, replacedBy: null } });
      throw lookupError;
    }
    if (!user) {
      return next(new AppError('Invalid or expired refresh token', 401, 'REFRESH_TOKEN_INVALID'));
    }
    if (user.isActive === false) {
      return next(new AppError('User account is inactive', 403, 'USER_INACTIVE'));
    }
    if (!user.sessionToken) {
      return next(new AppError('Session expired. Please sign in again.', 401, 'AUTH_SESSION_EXPIRED'));
    }

    const token = user.getSignedJwtToken();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + REFRESH_TTL_DAYS);
    try {
      await HHDRefreshToken.create({
        userId: user._id,
        tokenHash: newHash,
        deviceId: deviceId || stored.deviceId,
        expiresAt,
      });
    } catch (createError) {
      await HHDRefreshToken.updateOne({ _id: stored._id }, { $set: { revokedAt: null, replacedBy: null } });
      throw createError;
    }

    res.status(200).json(
      ResponseFormatter.success({
        token,
        refreshToken: newRefresh,
        expiresInSeconds: ACCESS_EXPIRE_SECONDS,
      }),
    );
  } catch (error) {
    next(error);
  }
}
