/** The fixed dashboard code works only for the configured number, and never in production. */
describe('pickAdminTestOtp', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function load(overrides: Record<string, string>) {
    Object.assign(process.env, {
      NODE_ENV: 'development',
      ALLOW_ADMIN_TEST_OTP: 'true',
      ADMIN_OTP_TEST_MOBILE: '8667769604',
      ADMIN_OTP_TEST_OTP: '8667',
      ...overrides,
    });
    jest.resetModules();
    return (require('./admin-otp-login.service') as typeof import('./admin-otp-login.service')).pickAdminTestOtp;
  }

  it('returns the code for the configured number only', () => {
    const pick = load({});
    expect(pick('8667769604')).toBe('8667');
    expect(pick('9876543210')).toBeNull();
    expect(pick('')).toBeNull();
  });

  it('is off in production even when the flag is set', () => {
    expect(load({ NODE_ENV: 'production' })('8667769604')).toBeNull();
  });

  it('is off without the flag or with an incomplete setup', () => {
    expect(load({ ALLOW_ADMIN_TEST_OTP: '' })('8667769604')).toBeNull();
    expect(load({ ADMIN_OTP_TEST_OTP: '86' })('8667769604')).toBeNull();
    expect(load({ ADMIN_OTP_TEST_MOBILE: '' })('')).toBeNull();
  });
});
