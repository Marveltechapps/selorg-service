/**
 * OBS-1: OTP_DEV_MODE must be refused in production (startup + runtime config).
 */
describe('OBS-1 OTP_DEV_MODE blocked in production', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function baseProd(): void {
    process.env.NODE_ENV = 'production';
    process.env.MONGO_URI = 'mongodb://localhost:27017/selorg';
    process.env.JWT_SECRET = 'x'.repeat(40);
    process.env.OTP_HASH_SECRET = 'y'.repeat(40);
    process.env.ALLOWED_ORIGINS = 'https://dashboard.selorg.com';
    process.env.TZ = 'Asia/Kolkata';
  }

  it('validateEnvironment throws when OTP_DEV_MODE is set in production', () => {
    baseProd();
    process.env.OTP_DEV_MODE = 'true';
    jest.resetModules();
    const { validateEnvironment } = require('./env') as typeof import('./env');
    expect(() => validateEnvironment()).toThrow(/OTP_DEV_MODE/);
  });

  it('appConfig.otp.devMode is false in production even if OTP_DEV_MODE=true', () => {
    baseProd();
    process.env.OTP_DEV_MODE = 'true';
    jest.resetModules();
    const { appConfig } = require('./env') as typeof import('./env');
    expect(appConfig.isProduction).toBe(true);
    expect(appConfig.otp.devMode).toBe(false);
  });

  it('loadOtpConfig().otpDevMode is false in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.OTP_DEV_MODE = '1';
    jest.resetModules();
    const { loadOtpConfig } = require('./otp') as typeof import('./otp');
    expect(loadOtpConfig().otpDevMode).toBe(false);
  });

  it('production SMS path with OTP_DEV_MODE still withholds OTP from logs', async () => {
    process.env.NODE_ENV = 'production';
    process.env.OTP_DEV_MODE = 'true';
    process.env.SMS_VENDOR_URL = '';
    process.env.MSG91_AUTH_KEY = '';
    process.env.FAST2SMS_API_KEY = '';
    process.env.TWILIO_ACCOUNT_SID = '';
    process.env.TWILIO_AUTH_TOKEN = '';
    process.env.TWILIO_PHONE_NUMBER = '';
    jest.resetModules();

    const info = jest.fn();
    const error = jest.fn();
    jest.doMock('../utils/logger', () => ({ logger: { info, error, warn: jest.fn(), debug: jest.fn() } }));

    const { sendOtpSms } = await import('../services/sms.service');
    const OTP = '7391';
    await sendOtpSms('9876543210', OTP);

    const msgs = [...info.mock.calls, ...error.mock.calls].map((c) => String(c[0] ?? ''));
    expect(msgs.join('\n')).not.toContain(OTP);
    expect(error).toHaveBeenCalled();
  });
});
