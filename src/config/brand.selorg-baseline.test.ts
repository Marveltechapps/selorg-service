/**
 * Selorg regression guard for the white-label refactor.
 *
 * `__fixtures__/selorg-brand-baseline.json` was captured from the code at tag
 * `sodakku-wl-baseline` (commit 68ae8bc), BEFORE any brand work. With APP_BRAND
 * unset (and with APP_BRAND=selorg) every Selorg-visible output must still be
 * byte-identical to that capture.
 */
import baseline from './__fixtures__/selorg-brand-baseline.json';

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

function resetEnv(brand: string | undefined) {
  for (const key of ENV_KEYS) delete process.env[key];
  if (brand !== undefined) process.env.APP_BRAND = brand;
  jest.resetModules();
}

afterAll(() => {
  process.env = { ...originalEnv };
  jest.resetModules();
});

describe.each([
  ['APP_BRAND unset', undefined],
  ['APP_BRAND=selorg', 'selorg'],
])('Selorg outputs are unchanged (%s)', (_label, brand) => {
  beforeEach(() => resetEnv(brand));

  it('rider and HSD verification emails', async () => {
    const { renderRiderVerificationEmail } = await import('../templates/riderVerificationEmail');
    const { renderHsdVerificationEmail } = await import('../templates/hsdVerificationEmail');
    expect(renderRiderVerificationEmail({ otp: '123456', expiresInMinutes: 5, year: 2026 })).toEqual(baseline.riderEmail);
    expect(renderHsdVerificationEmail({ otp: '123456', expiresInMinutes: 5, year: 2026 })).toEqual(baseline.hsdEmail);
  });

  it('customer legal policy defaults', async () => {
    const { POLICY_DEFAULTS } = await import('../modules/legal/policy-defaults');
    expect(POLICY_DEFAULTS).toEqual(baseline.policyDefaults);
  });

  it('payment redirect fallbacks and checkout-origin allowlist (production)', async () => {
    process.env.NODE_ENV = 'production';
    const pr = await import('../modules/payments/paymentRedirectUrls');
    expect(pr.resolveWebAppBaseUrl(silent)).toBe(baseline.payment.webAppBaseUrl);
    expect(pr.resolveWorldlineApiReturnUrl(silent)).toBe(baseline.payment.apiReturnUrl);
    expect(pr.PRODUCTION_WEB_APP_URL).toBe(baseline.payment.PRODUCTION_WEB_APP_URL);
    expect(pr.PRODUCTION_API_RETURN_URL).toBe(baseline.payment.PRODUCTION_API_RETURN_URL);
    for (const [origin, expected] of Object.entries(baseline.payment.sanitize)) {
      expect(pr.sanitizeCheckoutOrigin(origin, silent)).toBe(expected);
    }
  });

  it('CORS defaults and decisions', async () => {
    process.env.NODE_ENV = 'production';
    const cors = await import('./cors');
    expect(cors.getAllowedOrigins()).toEqual(baseline.corsProduction.allowed);
    for (const [origin, expected] of Object.entries(baseline.corsProduction.checks)) {
      expect(cors.isAllowedOrigin(origin)).toBe(expected);
    }
    process.env.NODE_ENV = 'development';
    expect(cors.getAllowedOrigins()).toEqual(baseline.corsDevelopment.allowed);
  });

  it('wallet labels in payment presentation and refunds', async () => {
    const pmd = await import('../modules/orders/paymentMethodDisplay');
    const view = await import('../modules/refunds/refunds.customer-view');
    expect(
      pmd.buildPaymentMethodPresentation({ paymentMethod: 'wallet', paymentMethodId: 'selorg_wallet', totalBill: 250 } as never, null),
    ).toEqual(baseline.walletPresentation);
    expect(view.customerRefundDestination('wallet')).toBe(baseline.refundDestinationWallet);
  });

  it('API documentation info and servers', async () => {
    const { swaggerSpec } = await import('./swagger');
    const spec = swaggerSpec as { info: unknown; servers: unknown };
    expect({ info: spec.info, servers: spec.servers }).toEqual(baseline.swaggerInfo);
  });
});
