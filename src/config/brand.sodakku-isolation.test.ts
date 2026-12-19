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

describe('Sodakku notifications', () => {
  beforeEach(() => sodakkuEnv());

  it('rebrands every outgoing email (rider, HSD, admin onboarding copy)', async () => {
    const { renderRiderVerificationEmail } = await import('../templates/riderVerificationEmail');
    const { renderHsdVerificationEmail } = await import('../templates/hsdVerificationEmail');
    const { rebrandEmailPayload } = await import('../services/email.service');
    const samples = [
      renderRiderVerificationEmail({ otp: '123456', expiresInMinutes: 5, year: 2026 }),
      renderHsdVerificationEmail({ otp: '123456', expiresInMinutes: 5, year: 2026 }),
      {
        subject: 'Your Selorg verification code',
        text: 'Hi A, a Selorg admin is creating your dashboard account. Email support@selorg.com.',
        html: '',
      },
    ];
    for (const sample of samples) {
      const out = rebrandEmailPayload({ ...sample, to: 'a@b.example', from: 'x@y.example' });
      expect(`${out.subject}\n${out.text}\n${out.html}`).not.toMatch(/selorg/i);
      expect(out.subject).toMatch(/Sodakku/);
    }
  });

  it('passes Selorg emails through untouched', async () => {
    sodakkuEnv();
    process.env.APP_BRAND = 'selorg';
    jest.resetModules();
    const { rebrandEmailPayload } = await import('../services/email.service');
    const payload = { to: 'a@b.example', from: 'x', subject: 'Selorg', text: 'Selorg', html: '<b>Selorg</b>' };
    expect(rebrandEmailPayload(payload)).toBe(payload);
  });

  it('uses Sodakku app names, SMS template, push title and sender defaults', async () => {
    // Empty (not deleted): env.ts runs dotenv, which would refill a deleted key from a local .env.
    process.env.CUSTOMER_APP_NAME = '';
    const { appConfig } = await import('./env');
    const { getBrand } = await import('./brand');
    const { normalizeVapidContact } = await import('../services/webpush.service');
    expect(appConfig.customerAppName).toBe('Sodakku Customer');
    expect(getBrand().messaging.smsOtpTemplate).not.toMatch(/selorg/i);
    expect(getBrand().messaging.webPushTitle).toBe('Sodakku');
    expect(normalizeVapidContact('')).not.toMatch(/selorg/i);
  });
});

describe('Sodakku customer-visible copy', () => {
  beforeEach(() => sodakkuEnv());

  it('wallet labels and refund destinations show the Sodakku wallet', async () => {
    const pmd = await import('../modules/orders/paymentMethodDisplay');
    const view = await import('../modules/refunds/refunds.customer-view');
    const presentation = pmd.buildPaymentMethodPresentation(
      // Stored payment-method id stays 'selorg_wallet' (data contract); only the label is branded.
      { paymentMethod: 'wallet', paymentMethodId: 'selorg_wallet', totalBill: 250 } as never,
      null,
    );
    expect(JSON.stringify(presentation)).not.toMatch(/selorg/i);
    expect(presentation.display).toBe('Sodakku Wallet');
    expect(view.customerRefundDestination('wallet')).toBe('Sodakku Wallet');
  });

  it('legal policy defaults contain no Selorg name, email or host', async () => {
    const { POLICY_DEFAULTS } = await import('../modules/legal/policy-defaults');
    expect(JSON.stringify(POLICY_DEFAULTS)).not.toMatch(/selorg/i);
    expect(Object.keys(POLICY_DEFAULTS)).toEqual([
      'refund',
      'cancellation',
      'delivery',
      'payments',
      'wallet',
      'quality',
      'account',
      'grievance',
    ]);
  });

  it('API documentation is branded for Sodakku', async () => {
    const { swaggerSpec } = await import('./swagger');
    expect(JSON.stringify((swaggerSpec as { info: unknown }).info)).not.toMatch(/selorg/i);
    expect(JSON.stringify((swaggerSpec as { servers: unknown }).servers)).not.toMatch(/selorg/i);
  });

  it('support placeholder emails are non-routable and still recognised', async () => {
    const { getBrand } = await import('./brand');
    const { isPlaceholderCustomerEmail } = await import('../utils/customerDisplay');
    const domain = getBrand().contact.supportPlaceholderEmailDomain;
    expect(domain).toBe('sodakku.internal');
    expect(isPlaceholderCustomerEmail(`customer-9876543210@${domain}`)).toBe(true);
    expect(getBrand().contact.workforceTicketPlaceholderEmail).toMatch(/@sodakku\.internal$/);
  });

  it('app-config, support phone and legal defaults never carry Selorg values', async () => {
    const { getBrand } = await import('./brand');
    const brand = getBrand();
    const values = [
      brand.contact.supportPhone,
      brand.contact.workforceSupportPhone,
      brand.legal.entityName,
      brand.legal.registeredAddress,
      brand.storeListings.playStoreUrl,
      brand.storeListings.appStoreUrl,
      brand.upiMerchantName,
      brand.appNames.loginBrandName,
    ];
    for (const value of values) {
      expect(value).not.toMatch(/selorg|9444183378/i);
    }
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

export {};
