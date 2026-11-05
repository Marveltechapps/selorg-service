/**
 * AUD-07 / AUD-08: OTP_HASH_SECRET production requirement + diagnostics flag docs.
 */
describe('AUD-08 OTP_HASH_SECRET', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function baseProdEnv(): void {
    process.env.NODE_ENV = 'production';
    process.env.MONGO_URI = 'mongodb://localhost:27017/selorg';
    process.env.JWT_SECRET = 'x'.repeat(40);
    // Empty string blocks dotenv re-hydration of a local .env value.
    process.env.OTP_HASH_SECRET = '';
    process.env.OTP_DEV_MODE = ''; // OBS-1: must not be true in production
    process.env.ALLOWED_ORIGINS = 'https://dashboard.selorg.com';
    process.env.REDIS_URL = 'redis://127.0.0.1:6379';
    process.env.TZ = 'Asia/Kolkata';
  }

  it('fails validateEnvironment in production when OTP_HASH_SECRET is missing', () => {
    baseProdEnv();
    jest.resetModules();
    const { validateEnvironment } = require('./env') as typeof import('./env');
    expect(() => validateEnvironment()).toThrow(/OTP_HASH_SECRET/);
  });

  it('accepts a strong OTP_HASH_SECRET in production', () => {
    baseProdEnv();
    process.env.OTP_HASH_SECRET = 'y'.repeat(40);
    jest.resetModules();
    const { validateEnvironment } = require('./env') as typeof import('./env');
    expect(() => validateEnvironment()).not.toThrow();
  });

  it('getOtpHashSecret never returns the old hard-coded fallback', () => {
    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = 'dev-jwt-secret-at-least-32-chars!!';
    process.env.OTP_HASH_SECRET = '';
    jest.resetModules();
    const { getOtpHashSecret } = require('../utils/otpHashSecret') as typeof import('../utils/otpHashSecret');
    const secret = getOtpHashSecret();
    expect(secret).not.toBe('selorg-admin-otp');
    expect(secret.length).toBeGreaterThan(10);
  });
});

describe('AUD-07 diagnostics gating', () => {
  it('app.ts mounts diag only via isDiagnosticsEnabled + authenticateAdmin', () => {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const appSrc = fs.readFileSync(path.join(__dirname, '../app.ts'), 'utf8');
    const diagSrc = fs.readFileSync(path.join(__dirname, 'diagnostics.ts'), 'utf8');
    expect(appSrc).toMatch(/isDiagnosticsEnabled\s*\(/);
    expect(appSrc).toMatch(/authenticateAdmin,\s*diagOrderFlowRouter|authenticateAdmin, diagOrderFlowRouter/);
    expect(appSrc).toMatch(/diagOrderFlowRouter/);
    expect(diagSrc).toMatch(/ENABLE_DIAG/);
    // Must not auto-mount diag for every non-production deployment.
    expect(appSrc).not.toMatch(/if\s*\(\s*!appConfig\.isProduction\s*\)\s*\{[\s\S]{0,200}diagOrderFlowRouter/);
  });
});
