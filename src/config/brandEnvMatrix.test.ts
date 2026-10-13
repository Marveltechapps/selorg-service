import { classifyEnvKey, requireBrandValue, resolveBrandConfig } from './brandEnvMatrix';

const SELORG = {
  JWT_SECRET: 'selorg-jwt-secret-value-0123456789abcdef',
  CUSTOMER_JWT_SECRET: 'selorg-customer-secret-0123456789abcdef',
  OTP_HASH_SECRET: 'selorg-otp-secret-0123456789',
  JWT_EXPIRES_IN: '7d',
  AWS_REGION: 'ap-south-1',
  GOOGLE_MAPS_API_KEY: 'selorg-maps-key',
  WORLDLINE_MERCHANT_ID: 'SELORG-MID',
  AWS_BUCKET_RIDER_PROFILE: 'selorg-rider-profile',
  CUSTOMER_APP_NAME: 'Selorg Customer',
  MONGO_URI: 'mongodb+srv://u:p@selorg.example/selorg',
  ALLOWED_ORIGINS: 'https://selorg.example',
};

const GOOD = {
  BRAND_KEY: 'sodakku',
  BRAND_ORIGINS: 'https://app.sodakku.test',
  CUSTOMER_APP_NAME: 'Sodakku',
  JWT_SECRET: 'sodakku-jwt-secret-value-0123456789abcd',
  CUSTOMER_JWT_SECRET: 'sodakku-customer-secret-0123456789abcd',
  OTP_HASH_SECRET: 'sodakku-otp-secret-0123456789',
};

describe('classifyEnvKey', () => {
  it('classifies secrets, shareable tuning, process keys, and unknown names', () => {
    expect(classifyEnvKey('JWT_SECRET')).toBe('brandSecret');
    expect(classifyEnvKey('GOOGLE_MAPS_API_KEY')).toBe('brandSecret');
    expect(classifyEnvKey('JWT_EXPIRES_IN')).toBe('shareable');
    expect(classifyEnvKey('MONGO_URI')).toBe('process');
    expect(classifyEnvKey('AWS_BUCKET_RIDER_PROFILE')).toBe('brandConfig');
    expect(classifyEnvKey('SOMETHING_NEW')).toBe('brandConfig');
  });
});

describe('resolveBrandConfig', () => {
  it('accepts a complete partner file and inherits only shareable names', () => {
    const r = resolveBrandConfig('sodakku', GOOD, SELORG);
    expect(r.errors).toEqual([]);
    expect(r.inherited.sort()).toEqual(['AWS_REGION', 'JWT_EXPIRES_IN']);
    expect(r.values.JWT_EXPIRES_IN).toBe('7d');
    for (const k of ['GOOGLE_MAPS_API_KEY', 'WORLDLINE_MERCHANT_ID', 'AWS_BUCKET_RIDER_PROFILE', 'ALLOWED_ORIGINS', 'MONGO_URI']) {
      expect(r.values[k]).toBeUndefined();
    }
  });

  it('treats an empty string as missing: shareable inherits, required fails', () => {
    const r = resolveBrandConfig('sodakku', { ...GOOD, JWT_EXPIRES_IN: '', OTP_HASH_SECRET: '   ' }, SELORG);
    expect(r.values.JWT_EXPIRES_IN).toBe('7d');
    expect(r.errors).toContain('OTP_HASH_SECRET is required for sodakku and is missing or empty.');
  });

  it('never inherits a secret or brand value that the partner left blank', () => {
    const r = resolveBrandConfig('sodakku', { ...GOOD, GOOGLE_MAPS_API_KEY: '', AWS_BUCKET_RIDER_PROFILE: '' }, SELORG);
    expect(r.values.GOOGLE_MAPS_API_KEY).toBeUndefined();
    expect(r.values.AWS_BUCKET_RIDER_PROFILE).toBeUndefined();
  });

  it('rejects secrets and identity copied from selorg', () => {
    const r = resolveBrandConfig(
      'sodakku',
      { ...GOOD, JWT_SECRET: SELORG.JWT_SECRET, CUSTOMER_APP_NAME: SELORG.CUSTOMER_APP_NAME },
      SELORG,
    );
    expect(r.errors).toEqual(
      expect.arrayContaining([
        'JWT_SECRET reuses the Selorg value; sodakku needs its own.',
        'CUSTOMER_APP_NAME reuses the Selorg value; sodakku needs its own.',
      ]),
    );
  });

  it('ignores process-owned keys such as MONGO_URI in the partner file', () => {
    const r = resolveBrandConfig('sodakku', { ...GOOD, MONGO_URI: 'mongodb://x/sodakku' }, SELORG);
    expect(r.ignoredProcessKeys).toEqual(['MONGO_URI']);
    expect(r.values.MONGO_URI).toBeUndefined();
  });

  it('fails a half-configured integration instead of falling back to selorg', () => {
    const r = resolveBrandConfig('sodakku', { ...GOOD, WORLDLINE_ENABLED: 'true', WORLDLINE_MERCHANT_ID: 'SDK-MID' }, SELORG);
    expect(r.errors.find((e) => e.startsWith('payments is partly configured'))).toContain('WORLDLINE_SALT');
  });

  it('rejects a BRAND_KEY for another brand', () => {
    expect(resolveBrandConfig('sodakku', { ...GOOD, BRAND_KEY: 'selorg' }, SELORG).errors).toContain('BRAND_KEY must be "sodakku".');
  });

  it('returns no values and one error when the partner file is missing', () => {
    const r = resolveBrandConfig('sodakku', null, SELORG);
    expect(r.values).toEqual({});
    expect(r.errors).toHaveLength(1);
  });

  it('never puts a value into an error message', () => {
    const r = resolveBrandConfig('sodakku', { ...GOOD, JWT_SECRET: SELORG.JWT_SECRET, WORLDLINE_MERCHANT_ID: 'SDK-MID-SECRET' }, SELORG);
    const text = JSON.stringify(r.errors);
    for (const v of [...Object.values(SELORG), ...Object.values(GOOD), 'SDK-MID-SECRET']) {
      if (v.length > 8) expect(text).not.toContain(v);
    }
  });

  it('requireBrandValue names the key, not the value', () => {
    const r = resolveBrandConfig('sodakku', GOOD, SELORG);
    expect(() => requireBrandValue(r, 'sodakku', 'FIREBASE_PRIVATE_KEY')).toThrow('FIREBASE_PRIVATE_KEY is not configured for sodakku.');
    expect(requireBrandValue(r, 'sodakku', 'JWT_SECRET')).toBe(GOOD.JWT_SECRET);
  });
});
