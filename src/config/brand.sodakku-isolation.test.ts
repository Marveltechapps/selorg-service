/**
 * A Sodakku deployment (APP_BRAND=sodakku) must never accept, redirect to, or
 * fall back to Selorg infrastructure, whatever the client sends.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- stand-in for the winston logger
const silent = { warn() {}, info() {}, error() {}, debug() {} } as any;

const ENV_KEYS = [
  'NODE_ENV',
  'APP_BRAND',
  'ALLOWED_ORIGINS',
  'CORS_ORIGIN',
  'WORLDLINE_WEB_APP_URL',
  'CUSTOMER_WEB_URL',
  'FRONTEND_URL',
  'WORLDLINE_RETURN_URL',
  'API_BASE_URL',
  'PUBLIC_API_URL',
  'ALLOW_LOCAL_PAYNIMO_REDIRECT',
];
const originalEnv = { ...process.env };

function sodakkuEnv(nodeEnv = 'production') {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.APP_BRAND = 'sodakku';
  process.env.NODE_ENV = nodeEnv;
  jest.resetModules();
}

afterAll(() => {
  process.env = { ...originalEnv };
  jest.resetModules();
});

describe('Sodakku CORS', () => {
  beforeEach(() => sodakkuEnv());

  it('does not auto-allow any Selorg origin in production', async () => {
    const cors = await import('./cors');
    for (const origin of [
      'https://dashboard.selorg.com',
      'https://www.dashboard.selorg.com',
      'https://www.selorg.com',
      'https://api.selorg.com',
    ]) {
      expect(cors.isAllowedOrigin(origin)).toBe(false);
    }
    expect(cors.getAllowedOrigins().some((o) => /selorg/i.test(o))).toBe(false);
  });

  it('allows its own configured origins', async () => {
    process.env.ALLOWED_ORIGINS = 'https://admin.sodakku.example';
    const cors = await import('./cors');
    expect(cors.isAllowedOrigin('https://admin.sodakku.example')).toBe(true);
  });

  it('development defaults do not include Selorg production origins', async () => {
    sodakkuEnv('development');
    const cors = await import('./cors');
    expect(cors.getAllowedOrigins().some((o) => /selorg/i.test(o))).toBe(false);
  });
});

describe('Sodakku S3 buckets', () => {
  beforeEach(() => {
    sodakkuEnv();
    for (const key of Object.keys(process.env)) if (key.startsWith('AWS_S3_BUCKET')) delete process.env[key];
  });

  it('refuses to upload when the bucket env var is unset instead of using a Selorg bucket', async () => {
    const s3 = await import('../services/s3.service');
    expect(() => s3.uploadProductImage('aGVsbG8=')).toThrow(/AWS_S3_BUCKET_PRODUCT_IMAGES/);
    expect(() => s3.uploadPickerProfileImage('u1', 'aGVsbG8=')).toThrow(/AWS_S3_BUCKET_PICKER_PROFILE/);
    expect(() => s3.uploadRiderProfileImage('u1', 'aGVsbG8=')).toThrow(/AWS_S3_BUCKET_RIDER_PROFILE/);
  });
});

describe('Sodakku payment redirects', () => {
  beforeEach(() => sodakkuEnv());

  it('never falls back to Selorg web or API URLs', async () => {
    const pr = await import('../modules/payments/paymentRedirectUrls');
    expect(pr.resolveWebAppBaseUrl(silent)).not.toMatch(/selorg/i);
    expect(pr.resolveWorldlineApiReturnUrl(silent)).not.toMatch(/selorg/i);
  });

  it('rejects a Selorg checkout origin sent by the client', async () => {
    const pr = await import('../modules/payments/paymentRedirectUrls');
    expect(pr.sanitizeCheckoutOrigin('https://www.selorg.com', silent)).toBeNull();
    expect(pr.sanitizeCheckoutOrigin('selorg.com', silent)).toBeNull();
    expect(pr.resolveWebAppBaseUrl(silent, 'https://www.selorg.com')).not.toMatch(/selorg/i);
  });

  it('uses the configured Sodakku URLs when set', async () => {
    process.env.WORLDLINE_WEB_APP_URL = 'https://www.sodakku.example';
    process.env.WORLDLINE_RETURN_URL = 'https://api.sodakku.example/api/v1/customer/payments/worldline/return';
    const pr = await import('../modules/payments/paymentRedirectUrls');
    expect(pr.resolveWebAppBaseUrl(silent)).toBe('https://www.sodakku.example');
    expect(pr.resolveWorldlineApiReturnUrl(silent)).toBe(
      'https://api.sodakku.example/api/v1/customer/payments/worldline/return',
    );
    expect(pr.sanitizeCheckoutOrigin('https://www.sodakku.example', silent)).toBe('https://www.sodakku.example');
  });
});
