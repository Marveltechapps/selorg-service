import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BRAND_KEYS,
  DEFAULT_BRAND,
  brandEnvReport,
  brandOriginTable,
  categorize,
  isBrandKey,
  loadBrandEnv,
  resolveBrandForOrigin,
} from './brands';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brands-test-'));
const write = (name: string, body: string) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, body);
  return file;
};

const SELORG = {
  MONGO_URI: 'mongodb+srv://s:p@selorg.example/selorg',
  JWT_SECRET: 'selorg-secret-that-is-at-least-32-characters',
  FIREBASE_PROJECT_ID: 'selorg-fb',
  WORLDLINE_MERCHANT_ID: 'S1',
};

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('brand registry', () => {
  it('defaults to selorg and knows sodakku', () => {
    expect(DEFAULT_BRAND).toBe('selorg');
    expect(BRAND_KEYS).toEqual(['selorg', 'sodakku']);
    expect(isBrandKey('sodakku')).toBe(true);
    expect(isBrandKey('Sodakku')).toBe(false);
    expect(isBrandKey(undefined)).toBe(false);
  });

  it('selorg reads the process env unchanged', () => {
    const env = { ...SELORG, PATH: '/bin' };
    const b = loadBrandEnv('selorg', env);
    expect(b.source).toBe('process');
    expect(b.values).toEqual(env);
  });
});

describe('loadBrandEnv(sodakku)', () => {
  it('parses its own file without touching process.env', () => {
    const file = write('.env.own', 'MONGO_URI=mongodb+srv://k:p@sodakku.example/sodakku\nSODAKKU_ONLY=1\n');
    const before = { ...process.env };
    const b = loadBrandEnv('sodakku', { SODAKKU_ENV_PATH: file });
    expect(b.source).toBe('file');
    expect(b.file).toBe('.env.own');
    expect(b.values.SODAKKU_ONLY).toBe('1');
    expect(process.env).toEqual(before);
    expect(process.env.SODAKKU_ONLY).toBeUndefined();
  });

  it('inherits nothing from selorg when no file exists', () => {
    const b = loadBrandEnv('sodakku', { ...SELORG, SODAKKU_ENV_PATH: path.join(tmp, 'missing') });
    expect(b.source).toBe('missing');
    expect(b.values).toEqual({});
  });
});

describe('brandEnvReport', () => {
  it('flags names copied from selorg and never returns values', () => {
    const file = write(
      '.env.copy',
      [
        `MONGO_URI=mongodb+srv://k:p@sodakku.example/`,
        `JWT_SECRET=${SELORG.JWT_SECRET}`,
        `FIREBASE_PROJECT_ID=${SELORG.FIREBASE_PROJECT_ID}`,
        'BRAND_KEY=sodakku',
      ].join('\n'),
    );
    const r = brandEnvReport(loadBrandEnv('sodakku', { SODAKKU_ENV_PATH: file }), SELORG);
    expect(r.inheritedFromSelorg.sort()).toEqual(['FIREBASE_PROJECT_ID', 'JWT_SECRET']);
    expect(r.brandSpecific.sort()).toEqual(['BRAND_KEY', 'MONGO_URI']);
    expect(r.missing).toEqual(['WORLDLINE_MERCHANT_ID']);
    expect(r.inheritedByCategory).toEqual({ auth: ['JWT_SECRET'], firebase: ['FIREBASE_PROJECT_ID'] });
    expect(r.problems).toEqual(
      expect.arrayContaining([
        'JWT_SECRET is shared with Selorg.',
        expect.stringContaining('MONGO_URI has no database name'),
        expect.stringContaining('BRAND_ORIGINS is not set'),
      ]),
    );
    const serialized = JSON.stringify(r);
    for (const v of [SELORG.JWT_SECRET, SELORG.FIREBASE_PROJECT_ID, 'sodakku.example']) expect(serialized).not.toContain(v);
  });

  it('reports a fully separate brand as clean', () => {
    const file = write(
      '.env.clean',
      'MONGO_URI=mongodb+srv://k:p@sodakku.example/sodakku\nJWT_SECRET=sodakku-secret-that-is-at-least-32-chars\nBRAND_ORIGINS=https://shop.sodakku.test\n',
    );
    const r = brandEnvReport(loadBrandEnv('sodakku', { SODAKKU_ENV_PATH: file }), SELORG);
    expect(r.inheritedFromSelorg).toEqual([]);
    expect(r.problems).toEqual([]);
  });

  it('treats a missing file as unconfigured, never as inherited', () => {
    const r = brandEnvReport(loadBrandEnv('sodakku', { ...SELORG, SODAKKU_ENV_PATH: path.join(tmp, 'none') }), SELORG);
    expect(r.inheritedFromSelorg).toEqual([]);
    expect(r.problems[0]).toContain('No .env.sodakku file');
  });

  it('categorizes integration names', () => {
    expect(categorize('MONGO_URI')).toBe('database');
    expect(categorize('JWT_REFRESH_SECRET')).toBe('auth');
    expect(categorize('GOOGLE_MAPS_API_KEY')).toBe('maps');
    expect(categorize('SMS_API_KEY')).toBe('otp_sms');
    expect(categorize('WORLDLINE_MERCHANT_ID')).toBe('payments');
    expect(categorize('SMTP_HOST')).toBe('email');
    expect(categorize('AWS_BUCKET_RIDER_PROFILE')).toBe('storage');
  });
});

describe('origin → brand resolution', () => {
  const file = write('.env.origins', 'BRAND_ORIGINS=https://Shop.Sodakku.test/, https://admin.sodakku.test\n');
  const table = brandOriginTable({ SODAKKU_ENV_PATH: file });

  it('matches only exact configured origins', () => {
    expect(resolveBrandForOrigin('https://shop.sodakku.test', table)).toBe('sodakku');
    expect(resolveBrandForOrigin('https://admin.sodakku.test/', table)).toBe('sodakku');
    expect(resolveBrandForOrigin('https://evil.shop.sodakku.test', table)).toBe('selorg');
    expect(resolveBrandForOrigin('http://shop.sodakku.test', table)).toBe('selorg');
  });

  it('falls back to selorg for selorg, unknown, and missing origins', () => {
    expect(resolveBrandForOrigin('https://dashboard.selorg.com', table)).toBe('selorg');
    expect(resolveBrandForOrigin(undefined, table)).toBe('selorg');
    expect(resolveBrandForOrigin('', table)).toBe('selorg');
  });

  it('ignores BRAND_ORIGINS inherited from the selorg env', () => {
    const t = brandOriginTable({ BRAND_ORIGINS: 'https://x.test', SODAKKU_ENV_PATH: path.join(tmp, 'none') });
    expect(t.size).toBe(0);
  });
});
