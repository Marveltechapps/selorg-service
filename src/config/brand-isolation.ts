/**
 * Startup guards that keep each brand deployment on its own infrastructure.
 *
 * Three layers, all keyed on the deployment brand (APP_BRAND), never on a request:
 *  1. Environment (`collectBrandEnvironmentIssues`, called from validateEnvironment):
 *     refuse to start when any infrastructure variable points at another brand,
 *     when a Sodakku placeholder / pending approval remains, when a variable that
 *     would otherwise fall back to shared or Selorg values is missing, or when a
 *     secret matches a known fingerprint of another brand's secret.
 *  2. MongoDB (`verifyDatabaseBrand`, after connect): a brand marker document
 *     binds a database to one brand.
 *  3. Redis (`verifyRedisBrand`, after warm-up): refuse to share a Redis with a
 *     running deployment of another brand.
 *
 * Selorg compatibility: with APP_BRAND unset, production only gets a warning.
 * Selorg never writes a marker; its checks are read-only, and a Redis conflict is
 * logged rather than fatal so a Sodakku mistake cannot take Selorg down.
 */
import crypto from 'crypto';
import {
  BRAND_IDS,
  BRAND_PROFILES,
  BUCKET_ENV_VARS,
  findPlaceholderFields,
  isBrandExplicitlyConfigured,
  parseBrandId,
  type BrandId,
  type BrandProfile,
} from './brand';

/** Infrastructure / identity variables that must never reference another brand. */
export const BRAND_SCOPED_ENV_VARS: readonly string[] = [
  // Data stores
  'MONGO_URI',
  'MONGODB_URI',
  'REDIS_URL',
  'REDIS_HOST',
  // Object storage / CDN / public URLs
  ...Object.values(BUCKET_ENV_VARS),
  'AWS_S3_BUCKET_CUSTOMER_AVATARS',
  'CDN_BASE_URL',
  'MEDIA_CDN_BASE',
  'FILE_BASE_URL',
  'PUBLIC_BASE_URL',
  'PICKER_UPLOAD_PUBLIC_BASE',
  'SUPPORT_ATTACHMENT_PUBLIC_BASE',
  'PICKER_UPDATE_URL',
  // Web / API origins, CORS, payment redirects
  'ALLOWED_ORIGINS',
  'CORS_ORIGIN',
  'API_BASE_URL',
  'PUBLIC_API_URL',
  'CUSTOMER_WEB_URL',
  'FRONTEND_URL',
  'WORLDLINE_RETURN_URL',
  'WORLDLINE_WEB_APP_URL',
  // Firebase
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  // Email identities
  'EMAIL_FROM',
  'ADMIN_EMAIL_FROM',
  'CUSTOMER_EMAIL_FROM',
  'RIDER_EMAIL_FROM',
  'PICKER_EMAIL_FROM',
  'HHD_EMAIL_FROM',
  'RESEND_FROM',
  'RESEND_VERIFIED_FROM',
  'CUSTOMER_RESEND_VERIFIED_FROM',
  'RIDER_RESEND_VERIFIED_FROM',
  'EMAIL_REPLY_TO',
  'EMAIL_USER',
  'WEB_PUSH_CONTACT_EMAIL',
  'PICKER_SUPPORT_EMAIL',
  // SMS / WhatsApp sender identity and copy
  'MSG91_SENDER',
  'SMS_VENDOR_URL',
  'SMS_MESSAGE_TEMPLATE',
  // App names shown to users
  'CUSTOMER_APP_NAME',
  'RIDER_APP_NAME',
  'HHD_APP_NAME',
];

/** Secrets whose values must never be shared between brands. */
export const BRAND_SECRET_ENV_VARS: readonly string[] = [
  'JWT_SECRET',
  'CUSTOMER_JWT_SECRET',
  'PICKER_JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'OTP_HASH_SECRET',
  'OTP_PEPPER',
  'PAYMENT_AES_KEY',
  'PAYMENT_AES_IV',
  'WORLDLINE_SALT',
  'WORLDLINE_ENC_KEY',
  'WORLDLINE_ENC_IV',
  'LOGISTICS_CRED_ENCRYPTION_KEY',
  'PORTER_API_KEY',
  'PORTER_HMAC_SECRET',
  'FIREBASE_PRIVATE_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'REDIS_PASSWORD',
  'MSG91_AUTH_KEY',
  'FAST2SMS_API_KEY',
  'TWILIO_AUTH_TOKEN',
  'EXOTEL_API_TOKEN',
  'RESEND_API_KEY',
  'BREVO_API_KEY',
  'SENDGRID_API_KEY',
  'EMAIL_PASS',
  'WEB_PUSH_VAPID_PRIVATE_KEY',
  'GOOGLE_MAPS_API_KEY',
];

/**
 * Variables a non-default brand must set in production, because their code
 * fallback would otherwise be shared with (or derived from) another brand.
 * Entries with `|` accept any one of the alternatives.
 */
export const NON_DEFAULT_BRAND_REQUIRED_ENV: readonly string[] = [
  ...Object.values(BUCKET_ENV_VARS),
  'ALLOWED_ORIGINS',
  'CUSTOMER_WEB_URL|WORLDLINE_WEB_APP_URL|FRONTEND_URL',
  'WORLDLINE_RETURN_URL|API_BASE_URL',
  'EMAIL_FROM|ADMIN_EMAIL_FROM',
  // Dedicated JWT secrets: otherwise customer/rider tokens fall back to the admin JWT_SECRET.
  'CUSTOMER_JWT_SECRET',
  'PICKER_JWT_SECRET',
  'MEDIA_CDN_BASE|CDN_BASE_URL',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'WEB_PUSH_VAPID_PUBLIC_KEY',
  'WEB_PUSH_VAPID_PRIVATE_KEY',
  'FOREIGN_SECRET_FINGERPRINTS',
];

/** Optional: comma-separated SHA-256 hex digests of another brand's secrets. */
export const FOREIGN_SECRET_FINGERPRINTS_ENV = 'FOREIGN_SECRET_FINGERPRINTS';

export interface BrandIssues {
  errors: string[];
  warnings: string[];
}

export function secretFingerprint(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function otherBrandMarkers(brand: BrandProfile): string[] {
  return BRAND_IDS.filter((id) => id !== brand.id).flatMap((id) => BRAND_PROFILES[id].infrastructure.markers);
}

function trimmed(env: NodeJS.ProcessEnv, key: string): string {
  return String(env[key] ?? '').trim();
}

/**
 * Pure check of an environment for a brand. `validateEnvironment()` turns the
 * errors into a failed start in production; outside production they are warnings.
 */
export function collectBrandEnvironmentIssues(env: NodeJS.ProcessEnv = process.env): BrandIssues {
  const errors: string[] = [];
  const warnings: string[] = [];
  const isProduction = trimmed(env, 'NODE_ENV').toLowerCase() === 'production';

  let brandId: BrandId;
  try {
    brandId = parseBrandId(env.APP_BRAND);
  } catch (err) {
    // An unknown brand is fatal in every environment: never guess a brand.
    return { errors: [(err as Error).message], warnings };
  }
  const brand = BRAND_PROFILES[brandId];
  const problems: string[] = [];

  if (!isBrandExplicitlyConfigured(env)) {
    if (isProduction) {
      warnings.push(
        `APP_BRAND is not set; defaulting to "${brand.id}". Set APP_BRAND explicitly on every production deployment.`,
      );
    }
  }

  // 1. No infrastructure variable may reference another brand.
  const markers = otherBrandMarkers(brand);
  for (const key of BRAND_SCOPED_ENV_VARS) {
    const value = trimmed(env, key).toLowerCase();
    if (!value) continue;
    const hit = markers.find((m) => value.includes(m));
    if (hit) {
      problems.push(`${key} references another brand ("${hit}"); brand "${brand.id}" must use its own infrastructure.`);
    }
  }

  // 2. Secrets must not match known fingerprints of another brand's secrets.
  const foreign = new Set(
    trimmed(env, FOREIGN_SECRET_FINGERPRINTS_ENV)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[0-9a-f]{64}$/.test(s)),
  );
  if (foreign.size) {
    for (const key of BRAND_SECRET_ENV_VARS) {
      const value = trimmed(env, key);
      if (value && foreign.has(secretFingerprint(value))) {
        problems.push(`${key} reuses a secret of another brand (fingerprint match). Generate a new secret.`);
      }
    }
  }

  // 3. Non-default brands: no placeholders, approvals or shared fallbacks in production.
  if (brand.id !== 'selorg') {
    const placeholders = findPlaceholderFields(brand);
    if (placeholders.length) {
      problems.push(`Brand "${brand.id}" still has placeholder values: ${placeholders.join(', ')}.`);
    }
    if (brand.pendingApprovals.length) {
      problems.push(`Brand "${brand.id}" has pending approvals: ${brand.pendingApprovals.join('; ')}.`);
    }
    for (const requirement of NON_DEFAULT_BRAND_REQUIRED_ENV) {
      const options = requirement.split('|');
      if (!options.some((key) => trimmed(env, key))) {
        problems.push(`${options.join(' or ')} must be set for brand "${brand.id}" (no shared fallback allowed).`);
      }
    }
    const jwt = trimmed(env, 'JWT_SECRET');
    for (const key of ['CUSTOMER_JWT_SECRET', 'PICKER_JWT_SECRET']) {
      if (jwt && trimmed(env, key) === jwt) {
        problems.push(`${key} must differ from JWT_SECRET for brand "${brand.id}".`);
      }
    }
    const smtp = Boolean(trimmed(env, 'EMAIL_HOST') && trimmed(env, 'EMAIL_USER') && trimmed(env, 'EMAIL_PASS'));
    const resend = Boolean(trimmed(env, 'RESEND_API_KEY'));
    if (!smtp && !resend) {
      problems.push(`An email provider is required for brand "${brand.id}" (SMTP or RESEND_API_KEY).`);
    }
    const smsUrl = trimmed(env, 'SMS_VENDOR_URL');
    if (smsUrl) {
      try {
        const parsed = new URL(smsUrl);
        if (!parsed.searchParams.get('sender')) {
          problems.push(`SMS_VENDOR_URL needs brand "${brand.id}" DLT sender (sender=).`);
        }
        if (!parsed.searchParams.get('t_id')) {
          problems.push(`SMS_VENDOR_URL needs brand "${brand.id}" DLT template id (t_id=).`);
        }
      } catch {
        problems.push('SMS_VENDOR_URL is not a valid URL.');
      }
    } else {
      problems.push(`SMS_VENDOR_URL is required for brand "${brand.id}" until another Sodakku SMS provider is configured.`);
    }
    const worldlineOn = ['1', 'true', 'yes', 'on'].includes(trimmed(env, 'WORLDLINE_ENABLED').toLowerCase());
    if (worldlineOn) {
      for (const key of ['WORLDLINE_MERCHANT_ID', 'WORLDLINE_MERCHANT_CODE', 'WORLDLINE_SCHEME_CODE', 'WORLDLINE_SALT']) {
        if (!trimmed(env, key)) problems.push(`${key} is required when WORLDLINE_ENABLED is on for brand "${brand.id}".`);
      }
    }
  }

  if (isProduction) errors.push(...problems);
  else warnings.push(...problems.map((p) => `[non-production] ${p}`));

  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// MongoDB brand marker
// ---------------------------------------------------------------------------

export const BRAND_MARKER_COLLECTION = 'platform_brand_marker';
const BRAND_MARKER_ID = 'deployment-brand';

/** Collections whose content proves a database already serves a live deployment. */
const DATA_COLLECTIONS = ['customer_orders', 'customer_users'];

/** Minimal driver surface used here (keeps this module testable without MongoDB). */
export interface BrandMarkerDb {
  collection(name: string): {
    findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
    insertOne(doc: Record<string, unknown>): Promise<unknown>;
    estimatedDocumentCount(): Promise<number>;
  };
}

export interface BrandGuardLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

function isTruthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase());
}

/** Strict mode: production, or BRAND_ISOLATION_STRICT=true (e.g. staging with NODE_ENV=staging). */
export function isBrandIsolationStrict(env: NodeJS.ProcessEnv = process.env): boolean {
  return trimmed(env, 'NODE_ENV').toLowerCase() === 'production' || isTruthy(env.BRAND_ISOLATION_STRICT);
}

/**
 * Bind the connected database to this deployment's brand.
 * - Marker for another brand → always fatal (this process is on the wrong database).
 * - Selorg: read-only; never writes a marker.
 * - Other brands, strict mode: an unmarked database is fatal unless
 *   BRAND_DB_BOOTSTRAP=true, and bootstrap is refused if the database already
 *   holds customers or orders. Non-strict: warning only.
 */
export async function verifyDatabaseBrand(
  db: BrandMarkerDb,
  brand: BrandProfile,
  log: BrandGuardLogger,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const markers = db.collection(BRAND_MARKER_COLLECTION);
  let marker: Record<string, unknown> | null;
  try {
    marker = await markers.findOne({ _id: BRAND_MARKER_ID });
  } catch (err) {
    const message = `Could not read the database brand marker: ${(err as Error).message}`;
    if (brand.id === 'selorg') {
      log.warn(`[brand] ${message}`);
      return;
    }
    throw new Error(message);
  }

  if (marker) {
    if (marker.brand !== brand.id) {
      throw new Error(
        `Database belongs to brand "${String(marker.brand)}" but this deployment is "${brand.id}". Check MONGO_URI.`,
      );
    }
    log.info('[brand] database brand marker verified', { brand: brand.id });
    return;
  }

  if (brand.id === 'selorg') return; // Selorg: read-only, unchanged behaviour.

  if (!isBrandIsolationStrict(env)) {
    log.warn(`[brand] database has no brand marker (brand "${brand.id}", non-strict mode)`);
    return;
  }

  if (!isTruthy(env.BRAND_DB_BOOTSTRAP)) {
    throw new Error(
      `Database has no brand marker for "${brand.id}". If this is the new, empty ${brand.id} database, ` +
        'start once with BRAND_DB_BOOTSTRAP=true to claim it, then remove the flag.',
    );
  }

  for (const name of DATA_COLLECTIONS) {
    const count = await db.collection(name).estimatedDocumentCount();
    if (count > 0) {
      throw new Error(
        `Refusing to claim an unmarked database for "${brand.id}": collection ${name} already has ${count} document(s). ` +
          'It probably belongs to another deployment. Check MONGO_URI.',
      );
    }
  }

  await markers.insertOne({ _id: BRAND_MARKER_ID, brand: brand.id, claimedAt: new Date() });
  log.warn(`[brand] database claimed for brand "${brand.id}". Remove BRAND_DB_BOOTSTRAP now.`);
}

// ---------------------------------------------------------------------------
// Redis brand check
// ---------------------------------------------------------------------------

/** Raw (unprefixed) key names whose presence proves another brand's deployment uses this Redis. */
export function foreignRedisSentinelKeys(brand: BrandProfile, jobLeaderKey: string): string[] {
  return BRAND_IDS.filter((id) => id !== brand.id).map(
    (id) => `${BRAND_PROFILES[id].infrastructure.redisKeyPrefix}${jobLeaderKey}`,
  );
}

export interface RedisEvalClient {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

/** ARGV is never key-prefixed by ioredis, so this checks raw key names. */
const RAW_EXISTS_LUA = "return redis.call('EXISTS', ARGV[1])";

/**
 * Detect a Redis shared with another brand's running deployment (its job-leader
 * lock is always present while it runs). Fatal for non-Selorg brands in strict
 * mode; logged for Selorg so another brand's mistake cannot stop Selorg.
 */
export async function verifyRedisBrand(
  redis: RedisEvalClient,
  brand: BrandProfile,
  jobLeaderKey: string,
  log: BrandGuardLogger,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  for (const key of foreignRedisSentinelKeys(brand, jobLeaderKey)) {
    let exists = 0;
    try {
      exists = Number(await redis.eval(RAW_EXISTS_LUA, 0, key));
    } catch (err) {
      log.warn('[brand] could not verify Redis brand isolation', { error: (err as Error).message });
      return;
    }
    if (!exists) continue;
    const message = `Redis is shared with another brand's deployment (found "${key}"). Each brand needs its own Redis.`;
    if (brand.id !== 'selorg' && isBrandIsolationStrict(env)) throw new Error(message);
    log.error(`[brand] ${message}`);
  }
}
