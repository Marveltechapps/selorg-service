/**
 * Shared OTP delivery — same providers Customer auth uses.
 * SMS: sms.service (MSG91 → Fast2SMS → Twilio)
 * Email: email.service (Resend → Brevo → SendGrid → SMTP)
 *
 * Callers pass 10-digit Indian mobiles (sms.service converts to +91 E.164).
 * Do not pre-wrap as +91 — that mismatches MSG91/vendor formatting.
 */
import { sendOtpSms, sendOtpWhatsApp } from './sms.service';
import { sendOtpEmail, isEmailConfigured, OtpEmailTemplate } from './email.service';
import { logger } from '../utils/logger';

export interface OtpDeliveryResult {
  sent: boolean;
  channel?: string;
  provider?: string;
  message?: string;
  errorCode?: string;
}

export async function deliverOtpToPhone(
  digits: string,
  otp: string,
  channel: string,
  otpExpiryMinutes = 5,
): Promise<OtpDeliveryResult> {
  const result =
    String(channel || 'sms').toLowerCase() === 'whatsapp'
      ? await sendOtpWhatsApp(digits, otp)
      : await sendOtpSms(digits, otp, otpExpiryMinutes);
  return {
    sent: result.sent,
    channel: result.channel,
    provider: result.provider,
    message: result.userMessage || result.internalLog,
    errorCode: result.errorCode,
  };
}

export async function deliverOtpToEmail(params: {
  email: string;
  otp: string;
  expiresInMinutes: number;
  appName: string;
  from?: string;
  template?: OtpEmailTemplate;
}): Promise<OtpDeliveryResult> {
  if (!isEmailConfigured()) {
    return {
      sent: false,
      channel: 'email',
      message: 'Email OTP is not configured on the server.',
      errorCode: 'EMAIL_NOT_CONFIGURED',
    };
  }
  const result = await sendOtpEmail({
    to: params.email,
    otp: params.otp,
    expiresInMinutes: params.expiresInMinutes,
    appName: params.appName,
    from: params.from,
    template: params.template,
  });
  return {
    sent: result.sent,
    channel: result.channel || 'email',
    provider: result.provider,
    message: result.userMessage || result.internalError,
    errorCode: result.sent ? undefined : 'EMAIL_GATEWAY_ERROR',
  };
}

/**
 * Await provider acceptance. Logs outcome. Does not invent success.
 */
export async function awaitOtpDelivery(
  label: string,
  target: string,
  start: () => Promise<OtpDeliveryResult>,
): Promise<OtpDeliveryResult> {
  try {
    const result = await start();
    logOtpDelivery(label, target, result);
    return result;
  } catch (e) {
    const message = (e as Error)?.message || 'Unable to send OTP';
    logger.error(`[OTP] ${label} delivery to ${target} threw: ${message}`);
    return { sent: false, message };
  }
}

export interface RacedOtpDelivery {
  /** True only when the provider settled inside the wait window. */
  settled: boolean;
  result?: OtpDeliveryResult;
}

/**
 * How long an OTP request may stay open waiting for a provider.
 * A gateway in front of the API (often ~30s) returns 502 when this chain
 * runs longer than that. The wait is capped so the HTTP call returns first.
 */
export function otpDeliveryWaitMs(): number {
  const parsed = parseInt(process.env.OTP_DELIVERY_WAIT_MS || '3500', 10);
  if (!Number.isFinite(parsed)) return 3500;
  return Math.max(1000, Math.min(8000, parsed));
}

function logOtpDelivery(label: string, target: string, result: OtpDeliveryResult): void {
  if (result.sent) {
    logger.info(`[OTP] ${label} delivered to ${target} via ${result.provider || result.channel || 'provider'}`);
  } else {
    logger.warn(`[OTP] ${label} delivery to ${target} failed: ${result.message || 'unknown error'}`);
  }
}

/**
 * Starts delivery and races it against the wait window. The provider call
 * keeps running after the race so a late accept still sends the message.
 */
export async function raceOtpDelivery(
  label: string,
  target: string,
  start: () => Promise<OtpDeliveryResult>,
  waitMs = otpDeliveryWaitMs(),
): Promise<RacedOtpDelivery> {
  const delivery = start().catch((e) => {
    const message = (e as Error)?.message || 'Unable to send OTP';
    logger.error(`[OTP] ${label} delivery to ${target} threw: ${message}`);
    return { sent: false, message } satisfies OtpDeliveryResult;
  });
  void delivery.then((result) => logOtpDelivery(label, target, result));

  return Promise.race<RacedOtpDelivery>([
    delivery.then((result) => ({ settled: true, result })),
    new Promise<RacedOtpDelivery>((resolve) => {
      setTimeout(() => resolve({ settled: false }), waitMs);
    }),
  ]);
}
