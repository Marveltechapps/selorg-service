import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { HHDUser } from './hhd.models';
import { createOTP, verifyOTP } from './hhd.otp.service';

/**
 * Stub: log the OTP instead of sending real SMS.
 * Replace with a real SMS gateway in production.
 */
async function sendSmsOtp(mobile: string, otp: string): Promise<void> {
  logger.info('[HHD OTP]', { mobile, otp });
}

/**
 * POST /auth/send-otp
 * Body: { mobile, mobileNumber }
 */
export async function sendOTP(req: Request, res: Response, next: NextFunction): Promise<void> {
  const { mobile, mobileNumber } = req.body as { mobile?: string; mobileNumber?: string };
  const mobileParam = mobile || mobileNumber;
  logger.info(`[Send OTP] Request received for mobile: ${mobileParam ?? 'N/A'}`);

  try {
    if (!mobileParam) {
      res.status(400).json({
        success: false,
        message: 'Please provide a mobile number',
        error: 'Mobile number is required',
      });
      return;
    }

    const normalizedMobile = String(mobileParam).replace(/\D/g, '').slice(-10);
    if (normalizedMobile.length !== 10 || /^0+$/.test(normalizedMobile)) {
      res.status(400).json({
        success: false,
        message: 'Please provide a valid 10-digit mobile number',
        error: 'Invalid mobile number format',
      });
      return;
    }

    let otp: string;
    try {
      otp = await createOTP(normalizedMobile);
    } catch (e) {
      res.status(500).json({
        success: false,
        message: 'Failed to store OTP',
        error: (e as Error).message,
      });
      return;
    }

    await sendSmsOtp(normalizedMobile, otp);

    // In dev/stub mode include otp in response so apps can auto-fill
    const isDev = process.env.NODE_ENV !== 'production';
    res.status(200).json({
      success: true,
      message: 'OTP sent successfully',
      data: {
        mobile: normalizedMobile,
        ...(isDev && { otp }),
      },
    });
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'An error occurred while sending OTP. Please try again.',
        error: (error as Error).message || 'Internal server error',
      });
    }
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
 * Body: { mobile, mobileNumber, otp, enteredOTP, deviceId }
 */
export async function verifyOTPHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const {
    mobile,
    mobileNumber,
    otp,
    enteredOTP,
    deviceId,
  } = req.body as {
    mobile?: string;
    mobileNumber?: string;
    otp?: string;
    enteredOTP?: string;
    deviceId?: string;
  };

  const mobileParam = mobile || mobileNumber;
  const otpParam = otp || enteredOTP;
  logger.info(`[Verify OTP] Request received for mobile: ${mobileParam ?? 'N/A'}`);

  try {
    if (!mobileParam) {
      res.status(400).json({
        success: false,
        message: 'Please provide mobile number',
        error: 'Mobile number is required',
      });
      return;
    }
    if (!otpParam) {
      res.status(400).json({
        success: false,
        message: 'Please provide OTP',
        error: 'OTP is required',
      });
      return;
    }

    const normalizedMobile = String(mobileParam).replace(/\D/g, '').slice(-10);
    const normalizedOtp = String(otpParam).trim();

    if (normalizedMobile.length !== 10 || /^0+$/.test(normalizedMobile)) {
      res.status(400).json({
        success: false,
        message: 'Please provide a valid 10-digit mobile number',
        error: 'Invalid mobile number format',
      });
      return;
    }
    if (!/^\d{4}$/.test(normalizedOtp)) {
      res.status(400).json({
        success: false,
        message: 'Invalid OTP format. Please enter a 4-digit code.',
        error: 'Invalid OTP format',
      });
      return;
    }

    let isValid: boolean;
    try {
      isValid = await Promise.race([
        verifyOTP(normalizedMobile, normalizedOtp),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error('OTP verification timeout')), 10000),
        ),
      ]);
    } catch (verifyError) {
      const msg = (verifyError as Error).message;
      const errMessage =
        msg.includes('timeout') || msg.includes('Database')
          ? 'Service temporarily unavailable. Please try again in a moment.'
          : 'Failed to verify OTP. Please try again.';
      res.status(500).json({ success: false, message: errMessage, error: 'OTP verification failed' });
      return;
    }

    if (!isValid) {
      res.status(400).json({
        success: false,
        message: 'Invalid or expired OTP. Please try again.',
        error: 'Invalid OTP',
      });
      return;
    }

    // Find or create HHD user
    let user = await HHDUser.findOne({ mobile: normalizedMobile });
    if (!user) {
      user = await HHDUser.create({ mobile: normalizedMobile, isActive: true });
    }
    user.lastLogin = new Date();
    if (deviceId) user.deviceId = deviceId;
    await user.save().catch(() => {});

    const token = user.getSignedJwtToken();

    res.status(200).json({
      success: true,
      message: 'OTP verified successfully',
      data: {
        token,
        user: {
          id: (user._id as { toString(): string }).toString(),
          mobile: user.mobile,
          name: user.name || null,
          role: user.role,
          email: user.email || null,
          warehouse: user.warehouse || null,
        },
      },
    });
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'An error occurred while verifying OTP. Please try again.',
        error: (error as Error).message || 'Internal server error',
      });
    }
  }
}

/**
 * GET /auth/me
 * Returns the current HHD user profile.
 */
export async function getMe(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    const user = await HHDUser.findById(userId).select('-password').lean();
    if (!user) {
      return next(new AppError('User not found', 404, 'NOT_FOUND'));
    }
    res.status(200).json({ success: true, data: user });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /auth/logout
 */
export async function logout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.info('[HHD Auth] User logged out', { userId: req.hhdUser?.id });
    res.status(200).json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    next(error);
  }
}
