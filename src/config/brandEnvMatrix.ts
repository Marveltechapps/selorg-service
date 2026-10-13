/**
 * Classification of every env name a partner brand may define, and the resolver that applies it.
 *
 * - shareable:   brand-neutral tuning. Missing or empty in the partner file → the Selorg value is used.
 * - brandSecret: credentials. Never inherited; must not equal the Selorg value when set.
 * - brandConfig: brand identity, hosts, buckets, senders, callbacks. Never inherited.
 * - process:     owned by the one shared process (`.env`). A partner value is ignored.
 *
 * Any name not listed here is treated as brandConfig: never inherited (fail closed).
 * Errors name keys only; values are never returned in messages.
 */

export type EnvClass = 'shareable' | 'brandSecret' | 'brandConfig' | 'process';

const SHAREABLE = [
  'JWT_EXPIRES_IN',
  'DEFAULT_DELIVERY_SLA_MINUTES',
  'CUSTOMER_MAX_CANCELLATIONS_PER_DAY',
  'USE_LEGACY_RIDER',
  'SMS_PARAM_MOBILE',
  'SMS_PARAM_MESSAGE',
  'SMS_METHOD',
  'SMS_PREPEND_COUNTRY_CODE',
  'SMS_COUNTRY_CODE',
  'OTP_DELIVERY_WAIT_MS',
  'PICKER_OTP_MAX_SENDS',
  'PICKER_OTP_THROTTLE_WINDOW_MINUTES',
  'PICKER_EMAIL_PROVIDER',
  'PICKER_EMAIL_FAST_TIMEOUT_MS',
  'PICKER_EMAIL_SEND_TIMEOUT_MS',
  'PICKER_FEATURE_EMAIL_LOGIN',
  'PICKER_SUPPORT_CHAT_HOURS',
  'WORLDLINE_HASH_ALGO',
  'WORLDLINE_MIN_AMOUNT_INR',
  'WORLDLINE_MAX_AMOUNT_INR',
  'WORLDLINE_RECONCILE_STALE_MINUTES',
  'EMAIL_PORT',
  'AWS_REGION',
] as const;

const BRAND_SECRET = [
  'JWT_SECRET',
  'CUSTOMER_JWT_SECRET',
  'PICKER_JWT_SECRET',
  'OTP_HASH_SECRET',
  'OTP_PEPPER',
  'WORLDLINE_MERCHANT_CODE',
  'WORLDLINE_MERCHANT_ID',
  'WORLDLINE_SCHEME_CODE',
  'WORLDLINE_SALT',
  'WORLDLINE_ENC_KEY',
  'WORLDLINE_ENC_IV',
  'SMS_VENDOR_URL',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'WEB_PUSH_VAPID_PUBLIC_KEY',
  'WEB_PUSH_VAPID_PRIVATE_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'RESEND_API_KEY',
  'EMAIL_USER',
  'EMAIL_PASS',
  'GOOGLE_MAPS_API_KEY',
  'DIDIT_API_KEY',
  'DIDIT_CLIENT_SECRET',
  'DIDIT_WORKFLOW_ID',
  'DIDIT_WEBHOOK_SECRET',
] as const;

const PROCESS = ['NODE_ENV', 'PORT', 'HOST', 'MONGO_URI', 'MONGODB_URI', 'DOTENV_PATH'] as const;

const classOf = new Map<string, EnvClass>();
for (const k of SHAREABLE) classOf.set(k, 'shareable');
for (const k of BRAND_SECRET) classOf.set(k, 'brandSecret');
for (const k of PROCESS) classOf.set(k, 'process');

export function classifyEnvKey(name: string): EnvClass {
  return classOf.get(name) ?? 'brandConfig';
}

/** Needed before a partner brand can be served at all. */
export const PARTNER_REQUIRED = ['BRAND_KEY', 'BRAND_ORIGINS', 'CUSTOMER_APP_NAME', 'JWT_SECRET', 'CUSTOMER_JWT_SECRET', 'OTP_HASH_SECRET'] as const;

/**
 * An integration is optional, but once any of its keys is set every listed key must be set,
 * so a half-configured provider cannot silently fall back to Selorg's account.
 */
export const INTEGRATION_GROUPS: Record<string, readonly string[]> = {
  payments: ['WORLDLINE_MERCHANT_CODE', 'WORLDLINE_MERCHANT_ID', 'WORLDLINE_SCHEME_CODE', 'WORLDLINE_SALT', 'WORLDLINE_ENC_KEY', 'WORLDLINE_ENC_IV', 'WORLDLINE_RETURN_URL'],
  sms_twilio: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_SMS_FROM'],
  firebase: ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'],
  web_push: ['WEB_PUSH_VAPID_PUBLIC_KEY', 'WEB_PUSH_VAPID_PRIVATE_KEY', 'WEB_PUSH_CONTACT_EMAIL'],
  storage: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_BUCKET_RIDER_PROFILE', 'AWS_BUCKET_RIDER_DOCUMENTS', 'AWS_S3_BUCKET_PICKER_PROFILE', 'AWS_S3_BUCKET_PICKER_DOCUMENTS'],
  kyc_didit: ['DIDIT_API_KEY', 'DIDIT_CLIENT_SECRET', 'DIDIT_WORKFLOW_ID', 'DIDIT_WEBHOOK_SECRET'],
};

/** Payments and SMS are switched on by these flags even before their credentials are set. */
const GROUP_ENABLERS: Record<string, (v: Record<string, string>) => boolean> = {
  payments: (v) => String(v.WORLDLINE_ENABLED || '').toLowerCase() === 'true',
};

/** Brand-specific values that must also differ from Selorg's (a copied value is not a brand value). */
const MUST_DIFFER_CONFIG = ['BRAND_ORIGINS', 'BRAND_API_HOSTS', 'CUSTOMER_APP_NAME', 'WORLDLINE_RETURN_URL', 'WORLDLINE_WEB_APP_URL', 'CUSTOMER_WEB_URL', 'FRONTEND_URL', 'TWILIO_SMS_FROM', 'TWILIO_WHATSAPP_FROM', 'AWS_BUCKET_RIDER_PROFILE', 'AWS_BUCKET_RIDER_DOCUMENTS', 'AWS_S3_BUCKET_PICKER_PROFILE', 'AWS_S3_BUCKET_PICKER_DOCUMENTS'];

export interface ResolvedBrandConfig {
  values: Readonly<Record<string, string>>;
  /** Shareable names filled from Selorg because the partner file left them missing or empty. */
  inherited: string[];
  /** Names present in the partner file that the shared process owns and ignores. */
  ignoredProcessKeys: string[];
  errors: string[];
}

const blank = (v: string | undefined): boolean => v === undefined || v.trim() === '';

/**
 * Applies the matrix to a partner file. Selorg values are only read for shareable names and for
 * equality checks; they never appear in the result for any other class.
 */
export function resolveBrandConfig(
  brandKey: string,
  partnerFile: Record<string, string> | null,
  selorgFile: Record<string, string>,
): ResolvedBrandConfig {
  const values: Record<string, string> = {};
  const inherited: string[] = [];
  const ignoredProcessKeys: string[] = [];
  const errors: string[] = [];

  if (!partnerFile) {
    return { values, inherited, ignoredProcessKeys, errors: [`No env file for ${brandKey}; nothing is inherited from Selorg.`] };
  }

  for (const [name, raw] of Object.entries(partnerFile)) {
    const cls = classifyEnvKey(name);
    if (cls === 'process') {
      if (!blank(raw)) ignoredProcessKeys.push(name);
      continue;
    }
    if (!blank(raw)) values[name] = raw;
  }
  for (const name of SHAREABLE) {
    if (blank(values[name]) && !blank(selorgFile[name])) {
      values[name] = selorgFile[name];
      inherited.push(name);
    }
  }

  if (values.BRAND_KEY !== undefined && values.BRAND_KEY !== brandKey) {
    errors.push(`BRAND_KEY must be "${brandKey}".`);
  }
  for (const name of PARTNER_REQUIRED) {
    if (blank(values[name])) errors.push(`${name} is required for ${brandKey} and is missing or empty.`);
  }
  for (const [name, value] of Object.entries(values)) {
    const cls = classifyEnvKey(name);
    if ((cls === 'brandSecret' || MUST_DIFFER_CONFIG.includes(name)) && !inherited.includes(name) && selorgFile[name] === value) {
      errors.push(`${name} reuses the Selorg value; ${brandKey} needs its own.`);
    }
  }
  for (const [group, keys] of Object.entries(INTEGRATION_GROUPS)) {
    const enabled = GROUP_ENABLERS[group]?.(values) || keys.some((k) => !blank(values[k]));
    if (!enabled) continue;
    const missing = keys.filter((k) => blank(values[k]));
    if (missing.length) errors.push(`${group} is partly configured for ${brandKey}; missing: ${missing.join(', ')}.`);
  }

  return { values: Object.freeze(values), inherited, ignoredProcessKeys, errors };
}

/** Reads one resolved value or throws naming the key (never the value). */
export function requireBrandValue(resolved: ResolvedBrandConfig, brandKey: string, name: string): string {
  const v = resolved.values[name];
  if (blank(v)) throw new Error(`${name} is not configured for ${brandKey}.`);
  return v;
}
