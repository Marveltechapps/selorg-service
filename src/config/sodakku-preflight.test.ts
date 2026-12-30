import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import webpush from 'web-push';

const root = path.resolve(__dirname, '../..');
const script = path.join(root, 'scripts', 'sodakku-preflight.mjs');

function runPreflight(env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sodakku-preflight-'));
  const file = path.join(dir, '.env.sodakku');
  const body = Object.entries(env)
    .map(([key, value]) => `${key}="${value.replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join('\n');
  fs.writeFileSync(file, `${body}\n`);
  try {
    const result = spawnSync(process.execPath, [script, '--env', file], { encoding: 'utf8' });
    const output = `${result.stdout}${result.stderr}`;
    const lines = output.split(/\r?\n/).map((line) => line.trim());
    return {
      status: result.status,
      output,
      errors: lines.filter((line) => line.startsWith('ERROR ')).map((line) => line.slice(6).trim()),
      warnings: lines.filter((line) => line.startsWith('WARN ')).map((line) => line.slice(5).trim()),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function baseEnv(): Record<string, string> {
  const secret = () => crypto.randomBytes(48).toString('base64url');
  return {
    APP_BRAND: 'sodakku',
    NODE_ENV: 'production',
    TZ: 'Asia/Kolkata',
    MONGO_URI: 'mongodb+srv://user:pass@cluster.example.mongodb.net/sodakku',
    REDIS_URL: 'rediss://:pass@redis.sodakku.com:6379',
    DISABLE_REDIS: 'false',
    JWT_SECRET: secret(),
    CUSTOMER_JWT_SECRET: secret(),
    PICKER_JWT_SECRET: secret(),
    JWT_REFRESH_SECRET: secret(),
    OTP_HASH_SECRET: secret(),
    OTP_PEPPER: secret(),
    PAYMENT_AES_KEY: crypto.randomBytes(32).toString('hex'),
    PAYMENT_AES_IV: crypto.randomBytes(16).toString('hex'),
    LOGISTICS_CRED_ENCRYPTION_KEY: secret(),
    FOREIGN_SECRET_FINGERPRINTS: crypto.createHash('sha256').update(secret()).digest('hex'),
    API_BASE_URL: 'https://api.sodakku.com',
    PUBLIC_API_URL: 'https://api.sodakku.com',
    PUBLIC_BASE_URL: 'https://api.sodakku.com',
    CUSTOMER_WEB_URL: 'https://www.sodakku.com',
    FRONTEND_URL: 'https://www.sodakku.com',
    ALLOWED_ORIGINS: 'https://admin.sodakku.com,https://www.sodakku.com,https://sodakku.com',
    WORLDLINE_ENABLED: '0',
    AWS_REGION: 'ap-south-1',
    AWS_S3_BUCKET: 'sodakku-assets',
    AWS_S3_BUCKET_PRODUCT_IMAGES: 'sodakku-product-images',
    AWS_S3_BUCKET_CUSTOMER_AVATARS: 'sodakku-customer-avatars',
    AWS_S3_BUCKET_PICKER_PROFILE: 'sodakku-picker-profile',
    AWS_S3_BUCKET_RIDER_PROFILE: 'sodakku-rider-profile',
    AWS_S3_BUCKET_PICKER_DOCUMENTS: 'sodakku-picker-documents',
    AWS_S3_BUCKET_FINANCE_DOCUMENTS: 'sodakku-finance-documents',
    AWS_S3_BUCKET_COMPLIANCE: 'sodakku-compliance',
    AWS_S3_BUCKET_SUPPORT: 'sodakku-support',
    MEDIA_CDN_BASE: 'https://cdn.sodakku.com',
    FIREBASE_PROJECT_ID: 'sodakku-test',
    FIREBASE_CLIENT_EMAIL: 'push@sodakku-test.iam.gserviceaccount.com',
    FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
    GOOGLE_MAPS_API_KEY: 'test-maps-key',
    EMAIL_HOST: 'mail.sodakku.com',
    EMAIL_PORT: '465',
    EMAIL_USER: 'admin@sodakku.com',
    EMAIL_PASS: 'test-pass',
    EMAIL_FROM: 'Sodakku <admin@sodakku.com>',
    SMS_VENDOR_URL: 'https://sms.example/api?user=u&pass=p&sender=SDKAPP&t_id=1207160000000000000&',
    SMS_MESSAGE_TEMPLATE: 'Your Sodakku verification code is {otp}.',
    WEB_PUSH_CONTACT_EMAIL: 'mailto:support@sodakku.com',
  };
}

function withVapid(env: Record<string, string>): Record<string, string> {
  const keys = webpush.generateVAPIDKeys();
  env.WEB_PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  env.WEB_PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  return env;
}

describe('Sodakku preflight', () => {
  it('accepts a complete Sodakku production environment', () => {
    const result = runPreflight(withVapid(baseEnv()));
    const envErrors = result.errors.filter(
      (error) => !/Firebase|SODAKKU_PLACEHOLDER|pending approvals|does not register|bundle ID/i.test(error),
    );
    expect(envErrors).toEqual([]);
  });

  it('refuses Selorg hosts and the shared Selorg SMS sender in production', () => {
    const env = withVapid(baseEnv());
    env.API_BASE_URL = 'https://api.selorg.com';
    env.SMS_VENDOR_URL = 'https://sms.example/api?user=u&pass=p&sender=EVOLGN&t_id=1207160000000000000&';
    const result = runPreflight(env);
    expect(result.errors.join('\n')).toMatch(/API_BASE_URL references Selorg/);
    expect(result.errors.join('\n')).toMatch(/SMS sender is the Selorg sender ID/);
  });

  it('accepts the approved shared EVOLGN sender only with its registered template', () => {
    const env = withVapid(baseEnv());
    env.SMS_VENDOR_URL = 'https://sms.example/api?user=u&pass=p&sender=EVOLGN&t_id=1707166841244742343&';
    env.SMS_MESSAGE_TEMPLATE =
      'Dear Applicant, Your OTP for Mobile No. Verification is {otp}. MJPTBCWREIS - EVOLGN';
    const approved = runPreflight(env);
    expect(approved.errors.join('\n')).not.toMatch(/SMS/);
    expect(approved.warnings.join('\n')).toMatch(/shared EVOLGN sender/);

    env.SMS_MESSAGE_TEMPLATE = 'Your Sodakku verification code is {otp}.';
    const wrongText = runPreflight(env);
    expect(wrongText.errors.join('\n')).toMatch(/must match the registered EVOLGN DLT template/);
  });

  it('refuses reused Sodakku secrets', () => {
    const env = withVapid(baseEnv());
    env.CUSTOMER_JWT_SECRET = env.JWT_SECRET;
    const result = runPreflight(env);
    expect(result.errors.join('\n')).toMatch(/CUSTOMER_JWT_SECRET reuses the same value as JWT_SECRET/);
  });

  it('keeps development usable when external services are missing', () => {
    const env = withVapid(baseEnv());
    env.NODE_ENV = 'development';
    env.REDIS_URL = '';
    env.AWS_S3_BUCKET = '';
    env.FIREBASE_PROJECT_ID = '';
    env.FIREBASE_CLIENT_EMAIL = '';
    env.FIREBASE_PRIVATE_KEY = '';
    const result = runPreflight(env);
    expect(result.errors).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('does not print secret values', () => {
    const env = withVapid(baseEnv());
    env.JWT_SECRET = 'tiny-value';
    const result = runPreflight(env);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.output).not.toContain('tiny-value');
  });

  it('passes for the local Sodakku development env file when present', () => {
    const file = path.join(root, '.env.sodakku');
    if (!fs.existsSync(file)) return;
    const result = spawnSync(process.execPath, [script, '--env', file], { encoding: 'utf8' });
    expect(result.status).toBe(0);
  });

  it('accepts the Customer Android and iOS Firebase IDs without printing secrets', () => {
    const result = runPreflight(withVapid(baseEnv()));
    expect(result.errors.join('\n')).not.toMatch(/Customer Android Firebase does not register com\.sodakku\.customer/);
    expect(result.errors.join('\n')).not.toMatch(/Customer iOS Firebase bundle ID is not com\.sodakku\.customer/);
    expect(result.output).not.toMatch(/AIza/);
  });
});
