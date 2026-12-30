import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import { getBrand } from './brand';
import { collectBrandEnvironmentIssues } from './brand-isolation';

// Load env vars before anything else reads process.env.
const rootDir = path.resolve(__dirname, '../..');
const defaultEnvPath = path.resolve(rootDir, '.env');
const prodEnvPath = path.resolve(rootDir, '.env.production');
const overrideEnvPath = process.env.DOTENV_PATH ? path.resolve(process.env.DOTENV_PATH) : null;
const isProd = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
const sodakkuBrand = String(process.env.APP_BRAND || '').trim().toLowerCase() === 'sodakku';
const sodakkuEnvPath = path.resolve(rootDir, isProd ? '.env.sodakku.production' : '.env.sodakku');
const selectedEnvPath =
  overrideEnvPath ||
  (sodakkuBrand && fs.existsSync(sodakkuEnvPath) ? sodakkuEnvPath : null) ||
  (isProd && fs.existsSync(prodEnvPath) ? prodEnvPath : defaultEnvPath);
dotenv.config({ path: selectedEnvPath });

function int(value: string | undefined, fallback: number): number {
  const n = parseInt(String(value), 10);
  return Number.isFinite(n) ? n : fallback;
}

export const appConfig = {
  port: int(process.env.PORT, 3333),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  apiVersion: process.env.API_VERSION || '1.0.0',
  isProduction: (process.env.NODE_ENV || 'development') === 'production',
  isTest: (process.env.NODE_ENV || 'development') === 'test',

  // JWT secrets are intentionally not exposed here — use getAdminJwtSecret()/getCustomerJwtSecret()
  // from utils/auth.ts, which throw instead of falling back to a placeholder when unset.

  disableCache: process.env.DISABLE_CACHE === 'true',
  disableApiEnvelope: process.env.DISABLE_API_ENVELOPE === '1' || process.env.DISABLE_API_ENVELOPE === 'true',

  cache: {
    default: int(process.env.CACHE_TTL_DEFAULT, 60),
    customer: {
      home: int(process.env.CACHE_TTL_CUSTOMER_HOME, 60),
      categories: int(process.env.CACHE_TTL_CUSTOMER_CATEGORIES, 120),
      products: int(process.env.CACHE_TTL_CUSTOMER_PRODUCTS, 60),
      legal: int(process.env.CACHE_TTL_CUSTOMER_LEGAL, 300),
      // Short TTL: search caches catalog/variant shape only; stock is always live-attached.
      search: int(process.env.CACHE_TTL_CUSTOMER_SEARCH, 45),
      bootstrap: int(process.env.CACHE_TTL_CUSTOMER_BOOTSTRAP, 45),
      default: int(process.env.CACHE_TTL_CUSTOMER, 60),
    },
  },

  rateLimit: {
    windowMs: int(process.env.RATE_LIMIT_WINDOW_MS, 900000),
    // Per token (or per IP when anonymous). 1000/15min is ~1.1 rps and 429s a
    // polling customer or many phones behind one carrier address.
    maxRequests: int(process.env.RATE_LIMIT_MAX_REQUESTS, 6000),
  },

  otp: {
    length: int(process.env.OTP_LENGTH, 4),
    ttlSeconds: int(process.env.OTP_TTL_SECONDS, 300),
    resendCooldownSeconds: int(process.env.OTP_RESEND_COOLDOWN_SECONDS, 30),
    maxVerifyAttempts: int(process.env.OTP_MAX_VERIFY_ATTEMPTS, 5),
    allowFixedTestOtp:
      (process.env.NODE_ENV || 'development') !== 'production' &&
      String(process.env.ALLOW_CUSTOMER_TEST_OTP || '').toLowerCase() === 'true',
    // OBS-1: never honour OTP_DEV_MODE in production even if mis-set in the environment.
    devMode:
      (process.env.NODE_ENV || 'development') !== 'production' &&
      (process.env.OTP_DEV_MODE === '1' || process.env.OTP_DEV_MODE === 'true'),
    testMobile: String(process.env.OTP_TEST_MOBILE || '').replace(/\D/g, '').slice(-10),
    testOtp: String(process.env.OTP_TEST_OTP || ''),
    // Dashboard phone login. Same rule as the customer test OTP: never in production.
    allowAdminTestOtp:
      (process.env.NODE_ENV || 'development') !== 'production' &&
      String(process.env.ALLOW_ADMIN_TEST_OTP || '').toLowerCase() === 'true',
    adminTestMobile: String(process.env.ADMIN_OTP_TEST_MOBILE || '').replace(/\D/g, '').slice(-10),
    adminTestOtp: String(process.env.ADMIN_OTP_TEST_OTP || '').trim(),
  },

  customerAppName: process.env.CUSTOMER_APP_NAME || getBrand().appNames.customer,
} as const;

/**
 * Validates required environment variables on startup. Call before connectDB()/listen().
 * Throws with a combined message so all problems surface in one failed deploy, not one-by-one.
 */
export function validateEnvironment(): void {
  const errors: string[] = [];
  const warnings: string[] = [];

  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    errors.push('MONGO_URI is required but not set');
  } else if (!/^mongodb(\+srv)?:\/\//.test(mongoUri)) {
    errors.push('MONGO_URI format is invalid. Must start with mongodb:// or mongodb+srv://');
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    errors.push('JWT_SECRET is required but not set');
  } else if (jwtSecret.length < 32) {
    errors.push(
      `JWT_SECRET must be at least 32 characters long. Current length: ${jwtSecret.length}. Generate with: openssl rand -base64 32`,
    );
  } else if (['your-secret-key', 'change-me', 'secret', 'password', '123456'].includes(jwtSecret.toLowerCase())) {
    errors.push('JWT_SECRET is too weak. Please use a strong, randomly generated secret.');
  }

  if (!process.env.ALLOWED_ORIGINS) {
    warnings.push('ALLOWED_ORIGINS not set - CORS will fall back to the built-in allow-list');
  }
  if (!process.env.NODE_ENV) {
    warnings.push('NODE_ENV not set - defaulting to development');
  }

  const otpHashSecret = (process.env.OTP_HASH_SECRET || '').trim();
  if (appConfig.isProduction) {
    if (!otpHashSecret) {
      errors.push('OTP_HASH_SECRET is required in production (admin OTP hashing)');
    } else if (otpHashSecret.length < 32) {
      errors.push(`OTP_HASH_SECRET must be at least 32 characters. Current length: ${otpHashSecret.length}`);
    } else if (['selorg-admin-otp', 'change-me', 'secret', 'password'].includes(otpHashSecret.toLowerCase())) {
      errors.push('OTP_HASH_SECRET is too weak. Generate with: openssl rand -base64 32');
    }
  } else if (!otpHashSecret) {
    warnings.push('OTP_HASH_SECRET not set — non-production will refuse hard-coded production fallbacks');
  }

  // OBS-1: OTP_DEV_MODE must never be enabled in production (logs plaintext OTPs).
  const otpDevRequested =
    process.env.OTP_DEV_MODE === '1' || String(process.env.OTP_DEV_MODE || '').toLowerCase() === 'true';
  if (appConfig.isProduction && otpDevRequested) {
    errors.push(
      'OTP_DEV_MODE cannot be enabled in production. Remove OTP_DEV_MODE or set NODE_ENV to a non-production value.',
    );
  }

  const hasSmsProvider = Boolean(
    (process.env.SMS_VENDOR_URL || '').trim() ||
      (process.env.MSG91_AUTH_KEY || '').trim() ||
      (process.env.FAST2SMS_API_KEY || '').trim() ||
      ((process.env.TWILIO_ACCOUNT_SID || '').trim() &&
        (process.env.TWILIO_AUTH_TOKEN || '').trim() &&
        (process.env.TWILIO_PHONE_NUMBER || process.env.TWILIO_SMS_FROM || process.env.TWILIO_FROM || '').trim()),
  );
  if (appConfig.isProduction && !hasSmsProvider) {
    warnings.push(
      'No SMS provider configured in production (SMS_VENDOR_URL / MSG91 / Fast2SMS / Twilio). Customer OTP SMS will fail; OTPs will not be written to logs.',
    );
  }

  // Multi-instance correctness: rate limits, Socket.IO adapter, and job leadership need Redis.
  const redisDisabled =
    ['true', '1', 'yes'].includes(String(process.env.DISABLE_REDIS || '').trim().toLowerCase());
  const redisConfigured =
    !redisDisabled &&
    (Boolean(String(process.env.REDIS_URL || '').trim()) ||
      ['true', '1', 'yes'].includes(String(process.env.REDIS_ENABLED || '').trim().toLowerCase()));
  if (appConfig.isProduction && !redisConfigured) {
    errors.push(
      'Redis is required in production (set REDIS_URL or REDIS_ENABLED=true). Without it, job leadership, Socket.IO fan-out, and shared rate limits are unsafe across replicas.',
    );
  }

  if (!process.env.TZ) {
    warnings.push('TZ not set — recommend TZ=Asia/Kolkata for ops tooling; business-day code uses explicit IST helpers regardless');
  } else if (process.env.TZ !== 'Asia/Kolkata') {
    warnings.push(`TZ=${process.env.TZ} — business-day calculations still use Asia/Kolkata helpers; prefer TZ=Asia/Kolkata for deployment`);
  }

  // White-label isolation: APP_BRAND validity, cross-brand infrastructure, placeholders, shared secrets.
  const brandIssues = collectBrandEnvironmentIssues(process.env);
  errors.push(...brandIssues.errors);
  warnings.push(...brandIssues.warnings);

  warnings.forEach((w) => console.warn(`[env] ${w}`));

  if (errors.length > 0) {
    throw new Error(`Environment validation failed:\n${errors.join('\n')}`);
  }
}

export default appConfig;
