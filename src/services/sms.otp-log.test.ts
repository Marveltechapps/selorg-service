/**
 * AUD-02: production must never log plaintext OTPs when no SMS provider is configured.
 */
describe('AUD-02 SMS OTP logging', () => {
  const OTP = '4829';
  const PHONE = '9876543210';
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
    jest.dontMock('../utils/logger');
    jest.clearAllMocks();
  });

  function clearSmsProviders(): void {
    // Empty string prevents dotenv from re-hydrating from .env (override: false).
    process.env.SMS_VENDOR_URL = '';
    process.env.MSG91_AUTH_KEY = '';
    process.env.FAST2SMS_API_KEY = '';
    process.env.TWILIO_ACCOUNT_SID = '';
    process.env.TWILIO_AUTH_TOKEN = '';
    process.env.TWILIO_PHONE_NUMBER = '';
    process.env.TWILIO_SMS_FROM = '';
    process.env.TWILIO_FROM = '';
    process.env.OTP_DEV_MODE = '';
  }

  async function runNoProvider(nodeEnv: string) {
    process.env.NODE_ENV = nodeEnv;
    clearSmsProviders();
    jest.resetModules();

    const info = jest.fn();
    const error = jest.fn();
    const warn = jest.fn();
    jest.doMock('../utils/logger', () => ({ logger: { info, error, warn, debug: jest.fn() } }));

    const { sendOtpSms } = await import('./sms.service');
    const result = await sendOtpSms(PHONE, OTP);
    return { result, info, error, warn };
  }

  it('does not log the OTP or full phone in production', async () => {
    const { result, info, error } = await runNoProvider('production');
    expect(result.sent).toBe(false);

    const allMessages = [...info.mock.calls, ...error.mock.calls].map((c) => String(c[0] ?? ''));
    expect(allMessages.join('\n')).not.toContain(OTP);
    expect(allMessages.join('\n')).not.toContain(PHONE);
    expect(error).toHaveBeenCalled();
    expect(String(error.mock.calls[0][0])).toMatch(/OTP withheld|No provider configured in production/i);
  });

  it('may log OTP in non-production with masked phone', async () => {
    const { result, info } = await runNoProvider('development');
    expect(result.sent).toBe(false);
    expect(info).toHaveBeenCalled();
    const msg = String(info.mock.calls[0][0]);
    expect(msg).toContain(OTP);
    expect(msg).not.toContain(PHONE);
    expect(msg).toMatch(/\*{4,}/);
  });
});
