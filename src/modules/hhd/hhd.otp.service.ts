import { logger } from '../../utils/logger';
import { HHDOTP } from './hhd.models';

function generateOTP(retryCount = 0): string {
  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  if (otp.length !== 4) {
    if (retryCount < 3) return generateOTP(retryCount + 1);
    return otp.padStart(4, '0').slice(0, 4);
  }
  return otp;
}

/**
 * Create (or replace) an OTP record for the given mobile number.
 * Deletes any existing unused OTPs first, then saves a new one.
 */
export async function createOTP(mobile: string, otpOverride?: string): Promise<string> {
  const normalizedMobile = String(mobile).trim();
  logger.info(`[OTP Service] Creating OTP for mobile: ${normalizedMobile}`);

  const otp = otpOverride != null ? String(otpOverride).trim() : generateOTP();
  const expiresAt = new Date();
  const expireMinutes = Math.max(
    1,
    Math.min(30, parseInt(process.env.OTP_EXPIRE_MINUTES || '5', 10)),
  );
  expiresAt.setMinutes(expiresAt.getMinutes() + expireMinutes);

  try {
    await HHDOTP.deleteMany({ mobile: normalizedMobile, isUsed: false });
  } catch (e) {
    logger.warn(`[OTP Service] Failed to delete existing OTPs: ${(e as Error).message}`);
  }

  const otpString = String(otp).trim();
  if (!/^\d{4}$/.test(otpString)) throw new Error(`Invalid OTP format: ${otpString}`);

  const created = await Promise.race([
    HHDOTP.create({ mobile: normalizedMobile, otp: otpString, expiresAt }),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Save OTP timeout')), 5000)),
  ]);

  const saved = await HHDOTP.findById(created._id);
  if (!saved) throw new Error('OTP was not saved correctly');

  logger.info(
    `[OTP Service] OTP created and saved: mobile=${normalizedMobile}, expires=${expiresAt.toISOString()}`,
  );
  return otpString;
}

/**
 * Verify an OTP for the given mobile number.
 * Marks the OTP as used on success.
 */
export async function verifyOTP(mobile: string, otp: string): Promise<boolean> {
  const normalizedMobile = String(mobile).trim();
  const normalizedOtp = String(otp).trim();
  logger.info(`[OTP Service] Verifying OTP: mobile=${normalizedMobile}`);

  const currentTime = new Date();
  let otpRecord = await Promise.race([
    HHDOTP.findOne({
      mobile: normalizedMobile,
      otp: normalizedOtp,
      isUsed: false,
      expiresAt: { $gt: currentTime },
    }).sort({ createdAt: -1 }),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Verify OTP timeout')), 5000)),
  ]);

  if (!otpRecord) {
    logger.info(`[OTP Service] No direct match, checking all OTPs for mobile=${normalizedMobile}`);
    const allOtps = await HHDOTP.find({ mobile: normalizedMobile })
      .sort({ createdAt: -1 })
      .limit(5);
    const validOtps = allOtps.filter((r) => !r.isUsed && r.expiresAt > currentTime);

    for (const record of validOtps) {
      const recordOtp = String(record.otp).trim();
      if (recordOtp === normalizedOtp) {
        otpRecord = record;
        break;
      }
      const rNum = parseInt(recordOtp, 10);
      const pNum = parseInt(normalizedOtp, 10);
      if (!isNaN(rNum) && !isNaN(pNum) && rNum === pNum) {
        otpRecord = record;
        break;
      }
    }
  }

  if (!otpRecord) {
    logger.warn(
      `[OTP Service] Verification failed: No valid OTP found for mobile=${normalizedMobile}`,
    );
    return false;
  }

  logger.info(`[OTP Service] OTP match found, marking as used`);
  await Promise.race([
    HHDOTP.updateOne({ _id: otpRecord._id, isUsed: false }, { $set: { isUsed: true } }),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Mark OTP timeout')), 5000)),
  ]);
  return true;
}

export const OTPService = { generateOTP, createOTP, verifyOTP };
