/**
 * Picker sign-in OTP must not surface a gateway 502 while a provider is still working,
 * and must keep the login / signup gates that run before any SMS is sent.
 */
import type { OtpDeliveryResult } from '../../services/otpDelivery.service';

jest.mock('./picker.models', () => ({
  PickerUser: { exists: jest.fn() },
  PickerOtp: {
    findOne: jest.fn(() => {
      const query = Promise.resolve(null) as Promise<null> & {
        select: () => typeof query;
        lean: () => Promise<null>;
      };
      query.select = () => query;
      query.lean = () => Promise.resolve(null);
      return query;
    }),
    findOneAndUpdate: jest.fn(async () => ({})),
  },
  PickerShiftAssignment: {},
  PickerAttendance: {},
  PickerActionLog: {},
  pickerDisplayRole: () => 'picker',
  parseWorkforceRole: (value: unknown) => (value === 'picker' || value === 'rider' ? value : null),
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: { findOne: jest.fn() },
}));

jest.mock('../auth/otp-rate-limit', () => ({
  assertOtpSendAllowed: jest.fn(async () => undefined),
  assertOtpDailySendAllowed: jest.fn(async () => undefined),
  assertOtpVerifyAllowed: jest.fn(async () => undefined),
  assertOtpDailyVerifyAllowed: jest.fn(async () => undefined),
  recordFailedOtpSession: jest.fn(async () => undefined),
}));

jest.mock('../../services/realtime.service', () => ({ emitOpsUpdate: jest.fn() }));

jest.mock('../../utils/publicUserId', () => ({
  claimPublicId: jest.fn(),
  workforcePublicPrefix: () => 'PKR',
}));

jest.mock('../app-review/app-review.seed', () => ({
  ensureAppReviewDemo: jest.fn(async () => ({})),
  resetAppReviewOrders: jest.fn(async () => ({})),
}));

jest.mock('../../services/otpDelivery.service', () => {
  const actual = jest.requireActual('../../services/otpDelivery.service') as typeof import('../../services/otpDelivery.service');
  return {
    ...actual,
    deliverOtpToPhone: jest.fn(),
    deliverOtpToEmail: jest.fn(),
  };
});

import { PickerOtp, PickerUser } from './picker.models';
import { deliverOtpToEmail, deliverOtpToPhone } from '../../services/otpDelivery.service';
import { resendOtp, sendOtp, sendOtpEmail } from './picker.auth.service';

const exists = PickerUser.exists as jest.Mock;
const storeOtp = PickerOtp.findOneAndUpdate as jest.Mock;
const deliverPhone = deliverOtpToPhone as jest.Mock;
const deliverEmail = deliverOtpToEmail as jest.Mock;

const sentSms: OtpDeliveryResult = { sent: true, channel: 'sms', provider: 'config_smsvendor' };

describe('picker login and signup send OTP', () => {
  const previousEnv = process.env.NODE_ENV;
  const previousWait = process.env.OTP_DELIVERY_WAIT_MS;

  beforeAll(() => {
    process.env.OTP_DELIVERY_WAIT_MS = '1000';
  });

  afterAll(() => {
    process.env.NODE_ENV = previousEnv;
    if (previousWait === undefined) delete process.env.OTP_DELIVERY_WAIT_MS;
    else process.env.OTP_DELIVERY_WAIT_MS = previousWait;
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    exists.mockReset();
    storeOtp.mockClear();
    deliverPhone.mockReset();
    deliverEmail.mockReset();
    deliverPhone.mockResolvedValue(sentSms);
    deliverEmail.mockResolvedValue({ sent: true, channel: 'email', provider: 'resend' });
  });

  it('returns 404 for login when the phone has no account and does not send', async () => {
    exists.mockResolvedValue(false);
    const result = await sendOtp('9811100101', { intent: 'login' });
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(404);
    expect(result.errorCode).toBe('USER_NOT_FOUND');
    expect(deliverPhone).not.toHaveBeenCalled();
    expect(storeOtp).not.toHaveBeenCalled();
  });

  it('returns 409 for signup when the phone already has an account and does not send', async () => {
    exists.mockResolvedValue(true);
    const result = await sendOtp('9811100101', { intent: 'signup' });
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(409);
    expect(result.errorCode).toBe('PHONE_EXISTS');
    expect(deliverPhone).not.toHaveBeenCalled();
  });

  it('still sends when intent is omitted so the rider app is unchanged', async () => {
    exists.mockResolvedValue(false);
    const result = await sendOtp('9811100102');
    expect(result.success).toBe(true);
    expect(result.statusCode).toBeUndefined();
    expect(result.deliveryStatus).toBe('sent');
    expect(deliverPhone).toHaveBeenCalledTimes(1);
  });

  it('stores a fixed OTP for the picker review phone and does not call the SMS provider', async () => {
    exists.mockResolvedValue(true);
    const result = await sendOtp('8667769601', { intent: 'login', workforceRole: 'picker' });
    expect(result.success).toBe(true);
    expect(result.deliveryStatus).toBe('sent');
    expect(deliverPhone).not.toHaveBeenCalled();
    expect(storeOtp).toHaveBeenCalledWith(
      { identifier: '8667769601' },
      expect.objectContaining({
        $set: expect.objectContaining({ identifier: '8667769601' }),
      }),
      expect.any(Object),
    );
    expect(JSON.stringify(result)).not.toContain('8667');
  });

  it('does not send SMS when the HSD review number is used in the picker app', async () => {
    const result = await sendOtp('8667769670', { intent: 'login', workforceRole: 'picker' });
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(404);
    expect(deliverPhone).not.toHaveBeenCalled();
    expect(storeOtp).not.toHaveBeenCalled();
  });

  it('returns 200 for an existing picker login when SMS is accepted', async () => {
    exists.mockResolvedValue(true);
    const result = await sendOtp('9811100103', { intent: 'login', preferredChannel: 'sms' });
    expect(result).toMatchObject({ success: true, deliveryStatus: 'sent', channel: 'sms' });
    expect(result.statusCode).toBeUndefined();
    expect(storeOtp).toHaveBeenCalled();
  });

  it('returns 200 pending instead of 502 when the provider is still working', async () => {
    exists.mockResolvedValue(true);
    let finish: (value: OtpDeliveryResult) => void = () => undefined;
    deliverPhone.mockImplementation(
      () => new Promise<OtpDeliveryResult>((resolve) => {
        finish = resolve;
      }),
    );

    const started = Date.now();
    const result = await sendOtp('9811100104', { intent: 'login' });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2500);
    expect(result).toMatchObject({ success: true, deliveryStatus: 'pending' });
    expect(result.statusCode).not.toBe(502);
    expect(storeOtp).toHaveBeenCalled();
    finish(sentSms);
  });

  it('keeps a production 502 when the provider rejects the message', async () => {
    process.env.NODE_ENV = 'production';
    exists.mockResolvedValue(true);
    deliverPhone.mockResolvedValue({
      sent: false,
      channel: 'sms',
      message: 'SMS service temporarily unavailable. Please try again later.',
      errorCode: 'SMS_INSUFFICIENT_BALANCE',
    });

    const result = await sendOtp('9811100105', { intent: 'login' });
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(502);
    expect(result.errorCode).toBe('SMS_INSUFFICIENT_BALANCE');
    expect(storeOtp).toHaveBeenCalled();
  });

  it('does not return 502 outside production when SMS is rejected', async () => {
    exists.mockResolvedValue(true);
    deliverPhone.mockResolvedValue({
      sent: false,
      message: 'SMS provider not configured. Contact support.',
      errorCode: 'SMS_GATEWAY_ERROR',
    });
    const result = await sendOtp('9811100106', { intent: 'login' });
    expect(result.success).toBe(true);
    expect(result.statusCode).toBeUndefined();
    expect(result.deliveryStatus).toBe('failed');
  });

  it('falls back to SMS when WhatsApp is rejected so login is not a 502', async () => {
    exists.mockResolvedValue(true);
    deliverPhone.mockImplementation(async (_phone: string, _otp: string, channel: string) => {
      if (channel === 'whatsapp') {
        return {
          sent: false,
          channel: 'whatsapp',
          message: 'OTP delivery is not enabled for this number yet. Please contact support.',
          errorCode: 'SMS_PROVIDER_RESTRICTED',
        };
      }
      return sentSms;
    });

    const result = await sendOtp('9811100107', { intent: 'login', preferredChannel: 'whatsapp' });
    expect(result).toMatchObject({ success: true, deliveryStatus: 'sent', channel: 'sms' });
    expect(result.statusCode).not.toBe(502);
    expect(deliverPhone).toHaveBeenCalledTimes(2);
  });

  it('resend uses the same login path', async () => {
    exists.mockResolvedValue(true);
    const result = await resendOtp('9811100108', { intent: 'login' });
    expect(result).toMatchObject({ success: true, deliveryStatus: 'sent' });
  });

  it('returns 404 for email login when no account exists', async () => {
    exists.mockResolvedValue(false);
    const result = await sendOtpEmail('missing@example.com', { intent: 'login' });
    expect(result.statusCode).toBe(404);
    expect(result.errorCode).toBe('USER_NOT_FOUND');
    expect(deliverEmail).not.toHaveBeenCalled();
  });

  it('returns 502 for email login in production when the mailbox provider rejects it', async () => {
    process.env.NODE_ENV = 'production';
    exists.mockResolvedValue(true);
    deliverEmail.mockResolvedValue({
      sent: false,
      channel: 'email',
      message: 'Failed to send email. Please try again.',
      errorCode: 'EMAIL_GATEWAY_ERROR',
    });
    const result = await sendOtpEmail('picker@example.com', { intent: 'login' });
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(502);
    expect(result.errorCode).toBe('EMAIL_GATEWAY_ERROR');
  });
});
