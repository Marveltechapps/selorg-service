import { actionFor, matchPolicy } from '../../config/rbac-routes';
import { resendOtpSchema, sendOtpSchema, verifyOtpSchema } from './admin-otp-login.service';

const challenge = 'a'.repeat(48);

describe('admin OTP login schemas', () => {
  it.each(['9876543210', '+91 98765 43210', '919876543210', '09876543210', '98765-43210'])(
    'normalises %s to a 10-digit mobile',
    (phone) => {
      expect(sendOtpSchema.parse({ phone })).toEqual({ phone: '9876543210' });
    },
  );

  it.each(['12345', '5876543210', '98765432101', 'abcdefghij', ''])('rejects %s', (phone) => {
    expect(sendOtpSchema.safeParse({ phone }).success).toBe(false);
  });

  it('rejects unknown fields', () => {
    expect(sendOtpSchema.safeParse({ phone: '9876543210', role: 'super_admin' }).success).toBe(false);
  });

  it('requires a 4-digit code and a well-formed challenge', () => {
    expect(verifyOtpSchema.safeParse({ challengeId: challenge, otp: '1234' }).success).toBe(true);
    expect(verifyOtpSchema.safeParse({ challengeId: challenge, otp: '12345' }).success).toBe(false);
    expect(verifyOtpSchema.safeParse({ challengeId: challenge, otp: '123456' }).success).toBe(false);
    expect(verifyOtpSchema.safeParse({ challengeId: challenge, otp: '12a4' }).success).toBe(false);
    expect(verifyOtpSchema.safeParse({ challengeId: 'xyz', otp: '1234' }).success).toBe(false);
    expect(resendOtpSchema.safeParse({ challengeId: challenge }).success).toBe(true);
    expect(resendOtpSchema.safeParse({ challengeId: challenge.toUpperCase() }).success).toBe(false);
  });
});

describe('floor and home publish route policies', () => {
  it.each([
    ['GET', '/admin/hhd/picking/ORD1/pickers', 'picking', 'view'],
    ['POST', '/admin/hhd/picking/ORD1/start', 'picking', 'assign'],
    ['POST', '/admin/hhd/picking/ORD1/complete', 'picking', 'edit'],
    ['POST', '/admin/hhd/bags/ORD1/handover', 'bags', 'edit'],
    ['POST', '/customer/admin/home/builder/publish', 'cms-home', 'publish'],
    ['POST', '/customer/admin/home/builder/revert', 'cms-home', 'publish'],
  ])('%s %s needs %s:%s', (method, path, module, action) => {
    const hit = matchPolicy(path);
    expect(hit).not.toBeNull();
    expect(hit!.policy.modules).toContain(module);
    expect(actionFor(method, path, hit!.policy)).toBe(action);
  });
});
