import type { ZodType } from 'zod';
import { verifyOtpEmailSchema, verifyOtpSchema } from './picker.rider.validation';
import { validate } from '../../middleware/validate.middleware';
import { pickerConfig, workerHubIsLocked } from './picker.config';

function postOtp(schema: ZodType, body: Record<string, unknown>) {
  const req = { body, originalUrl: '/api/v1/picker/auth/verify-otp' };
  const res = {
    statusCode: 200,
    payload: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.payload = payload;
      return this;
    },
  };
  let reachedHandler = false;
  validate(schema)(req as never, res as never, () => {
    reachedHandler = true;
  });
  return { reachedHandler, statusCode: res.statusCode, body: req.body };
}

describe('picker login OTP route', () => {
  const code = '1234';

  it('lets a 4-digit phone code through the verify route', () => {
    expect(pickerConfig.otpLength).toBe(4);
    const result = postOtp(verifyOtpSchema, { phone: '9876543210', otp: code });
    expect(result.reachedHandler).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.body.otp).toBe(code);
  });

  it('lets a 4-digit email code through the verify route', () => {
    const result = postOtp(verifyOtpEmailSchema, { email: 'picker@example.com', otp: code });
    expect(result.reachedHandler).toBe(true);
    expect(result.body.otp).toBe(code);
  });

  it('rejects a 6-digit code before the handler runs', () => {
    const phone = postOtp(verifyOtpSchema, { phone: '9876543210', otp: '123456' });
    const email = postOtp(verifyOtpEmailSchema, { email: 'picker@example.com', otp: '123456' });
    expect(phone.reachedHandler).toBe(false);
    expect(phone.statusCode).toBe(422);
    expect(email.reachedHandler).toBe(false);
    expect(verifyOtpSchema.safeParse({ phone: '9876543210', otp: '1234' }).success).toBe(true);
    expect(verifyOtpSchema.safeParse({ phone: '9876543210', otp: '123456' }).success).toBe(false);
  });
});

describe('hub changes after approval', () => {
  it('stays open during onboarding and locks once the worker is approved', () => {
    expect(workerHubIsLocked(null)).toBe(false);
    expect(workerHubIsLocked({ status: 'PENDING' })).toBe(false);
    expect(workerHubIsLocked({ status: 'ACTIVE' })).toBe(true);
    expect(workerHubIsLocked({ status: 'PENDING', approvedAt: new Date() })).toBe(true);
  });
});
