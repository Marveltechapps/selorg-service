import fs from 'fs';
import os from 'os';
import path from 'path';
import { getAdminJwtSecret, getCustomerJwtSecret, hashOtp } from './auth';
import { resetBrandOriginCache } from '../config/brands';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-brand-test-'));
const SELORG = {
  JWT_SECRET: 'selorg-admin-secret-0123456789abcdefghij',
  CUSTOMER_JWT_SECRET: 'selorg-customer-secret-0123456789abcdef',
  OTP_HASH_SECRET: 'selorg-otp-secret-0123456789abcdefghijk',
};
const SODAKKU = {
  JWT_SECRET: 'sodakku-admin-secret-0123456789abcdefghi',
  CUSTOMER_JWT_SECRET: 'sodakku-customer-secret-0123456789abcde',
  OTP_HASH_SECRET: 'sodakku-otp-secret-0123456789abcdefghij',
};
const KEYS = ['SODAKKU_ENV_PATH', 'DOTENV_PATH', 'JWT_SECRET', 'CUSTOMER_JWT_SECRET', 'OTP_PEPPER'];
const saved: Record<string, string | undefined> = {};

const selorgFile = path.join(tmp, '.env.selorg');
fs.writeFileSync(selorgFile, Object.entries(SELORG).map(([k, v]) => `${k}=${v}`).join('\n'));

function useSodakkuFile(body: string | null): void {
  resetBrandOriginCache();
  if (body === null) {
    process.env.SODAKKU_ENV_PATH = path.join(tmp, 'does-not-exist');
    return;
  }
  const file = path.join(tmp, `.env.sodakku.${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(file, body);
  process.env.SODAKKU_ENV_PATH = file;
}

const full = [
  'BRAND_KEY=sodakku',
  'BRAND_ORIGINS=https://shop.sodakku.test',
  'CUSTOMER_APP_NAME=Sodakku',
  ...Object.entries(SODAKKU).map(([k, v]) => `${k}=${v}`),
].join('\n');

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.DOTENV_PATH = selorgFile;
  process.env.JWT_SECRET = SELORG.JWT_SECRET;
  process.env.CUSTOMER_JWT_SECRET = SELORG.CUSTOMER_JWT_SECRET;
  delete process.env.OTP_PEPPER;
});
afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetBrandOriginCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('per-brand auth secrets', () => {
  it('Selorg (and no brand) keep the existing process secrets', () => {
    useSodakkuFile(full);
    expect(getAdminJwtSecret()).toBe(SELORG.JWT_SECRET);
    expect(getAdminJwtSecret('selorg')).toBe(SELORG.JWT_SECRET);
    expect(getCustomerJwtSecret('selorg')).toBe(SELORG.CUSTOMER_JWT_SECRET);
  });

  it('Sodakku uses only its own secrets', () => {
    useSodakkuFile(full);
    expect(getAdminJwtSecret('sodakku')).toBe(SODAKKU.JWT_SECRET);
    expect(getCustomerJwtSecret('sodakku')).toBe(SODAKKU.CUSTOMER_JWT_SECRET);
    expect(hashOtp('123456', 'sodakku')).not.toBe(hashOtp('123456', 'selorg'));
  });

  it('a missing Sodakku file fails closed instead of using Selorg secrets', () => {
    useSodakkuFile(null);
    expect(() => getCustomerJwtSecret('sodakku')).toThrow(/sodakku configuration is invalid/);
    expect(() => getAdminJwtSecret('sodakku')).toThrow();
    expect(() => hashOtp('123456', 'sodakku')).toThrow();
  });

  it('a blank or Selorg-copied secret fails closed and never echoes values', () => {
    useSodakkuFile(full.replace(`CUSTOMER_JWT_SECRET=${SODAKKU.CUSTOMER_JWT_SECRET}`, 'CUSTOMER_JWT_SECRET='));
    expect(() => getCustomerJwtSecret('sodakku')).toThrow();

    useSodakkuFile(full.replace(SODAKKU.JWT_SECRET, SELORG.JWT_SECRET));
    let message = '';
    try {
      getAdminJwtSecret('sodakku');
    } catch (e) {
      message = String(e);
    }
    expect(message).toMatch(/sodakku configuration is invalid/);
    for (const v of [...Object.values(SELORG), ...Object.values(SODAKKU)]) expect(message).not.toContain(v);
  });
});
