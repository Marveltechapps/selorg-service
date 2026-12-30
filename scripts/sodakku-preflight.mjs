#!/usr/bin/env node
/**
 * Sodakku-only environment preflight.
 *
 *   node scripts/sodakku-preflight.mjs --env .env.sodakku
 *   node scripts/sodakku-preflight.mjs --env .env.sodakku.production
 *
 * Checks the Sodakku backend environment without contacting any external
 * service. Secret values are never printed.
 *
 * In production mode every mandatory gap is an error. In development mode
 * gaps in optional external services are warnings, so local development
 * stays usable; unsafe secrets are errors in both modes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SECRET_KEYS = [
  'JWT_SECRET',
  'CUSTOMER_JWT_SECRET',
  'PICKER_JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'OTP_HASH_SECRET',
  'OTP_PEPPER',
  'PAYMENT_AES_KEY',
  'PAYMENT_AES_IV',
  'LOGISTICS_CRED_ENCRYPTION_KEY',
  'WEB_PUSH_VAPID_PRIVATE_KEY',
];

const BUCKET_KEYS = [
  'AWS_S3_BUCKET',
  'AWS_S3_BUCKET_PRODUCT_IMAGES',
  'AWS_S3_BUCKET_CUSTOMER_AVATARS',
  'AWS_S3_BUCKET_PICKER_PROFILE',
  'AWS_S3_BUCKET_RIDER_PROFILE',
  'AWS_S3_BUCKET_PICKER_DOCUMENTS',
  'AWS_S3_BUCKET_FINANCE_DOCUMENTS',
  'AWS_S3_BUCKET_COMPLIANCE',
  'AWS_S3_BUCKET_SUPPORT',
];

const SCOPED_KEYS = [
  'MONGO_URI',
  'REDIS_URL',
  'REDIS_HOST',
  ...BUCKET_KEYS,
  'MEDIA_CDN_BASE',
  'CDN_BASE_URL',
  'ALLOWED_ORIGINS',
  'API_BASE_URL',
  'PUBLIC_API_URL',
  'PUBLIC_BASE_URL',
  'CUSTOMER_WEB_URL',
  'FRONTEND_URL',
  'WORLDLINE_RETURN_URL',
  'WORLDLINE_WEB_APP_URL',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'EMAIL_FROM',
  'EMAIL_REPLY_TO',
  'EMAIL_USER',
  'EMAIL_HOST',
  'RESEND_FROM',
  'WEB_PUSH_CONTACT_EMAIL',
  'SMS_VENDOR_URL',
  'SMS_MESSAGE_TEMPLATE',
  'MSG91_SENDER',
];

const FINGERPRINTED_SECRETS = [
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
  'FIREBASE_PRIVATE_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'REDIS_PASSWORD',
  'RESEND_API_KEY',
  'EMAIL_PASS',
  'WEB_PUSH_VAPID_PRIVATE_KEY',
  'GOOGLE_MAPS_API_KEY',
];

const PLACEHOLDER = /SODAKKU_PLACEHOLDER|\.invalid\b|your-|<[^>]+>|change-me|placeholder/i;
const SELORG = /selorg/i;
const WEAK = new Set(['your-secret-key', 'change-me', 'secret', 'password', '123456', 'selorg-admin-otp']);
const SHARED_SMS_SENDERS = new Set(['EVOLGN']);
/**
 * Shared DLT registration the owner approved for Sodakku (30 Dec 2026).
 * The sender is accepted only with this template id and this exact text,
 * because DLT rejects any message that differs from the registered template.
 */
const APPROVED_SHARED_SMS = {
  sender: 'EVOLGN',
  templateId: '1707166841244742343',
  text: 'Dear Applicant, Your OTP for Mobile No. Verification is {otp}. MJPTBCWREIS - EVOLGN',
};

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function val(env, key) {
  return String(env[key] ?? '').trim();
}

function truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isSodakkuHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'sodakku.com' || h.endsWith('.sodakku.com');
}

function isLocalHost(host) {
  return ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(String(host || '').toLowerCase());
}

function decodeAes(value) {
  if (/^[0-9a-fA-F]+$/.test(value) && (value.length === 32 || value.length === 64)) {
    return Buffer.from(value, 'hex');
  }
  return Buffer.from(value, 'base64');
}

function vapidPairMatches(publicKey, privateKey) {
  try {
    const pub = Buffer.from(publicKey, 'base64url');
    const priv = Buffer.from(privateKey, 'base64url');
    if (pub.length !== 65 || pub[0] !== 4 || priv.length !== 32) return false;
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(priv);
    return ecdh.getPublicKey().equals(pub);
  } catch {
    return false;
  }
}

/**
 * @param {Record<string, string>} env
 */
export function checkSodakkuEnv(env) {
  const errors = [];
  const warnings = [];
  const production = val(env, 'NODE_ENV').toLowerCase() === 'production';
  const need = (ok, message) => {
    if (ok) return;
    if (production) errors.push(message);
    else warnings.push(message);
  };
  const fail = (ok, message) => {
    if (!ok) errors.push(message);
  };

  fail(val(env, 'APP_BRAND').toLowerCase() === 'sodakku', 'APP_BRAND must be sodakku');
  need(['development', 'production', 'test'].includes(val(env, 'NODE_ENV').toLowerCase()), 'NODE_ENV must be development or production');
  need(val(env, 'TZ') === 'Asia/Kolkata', 'TZ should be Asia/Kolkata');

  // Secrets
  const seen = new Map();
  for (const key of SECRET_KEYS) {
    const value = val(env, key);
    fail(Boolean(value), `${key} is required`);
    if (!value) continue;
    fail(value.length >= 32 || key === 'PAYMENT_AES_IV', `${key} must be at least 32 characters`);
    fail(!WEAK.has(value.toLowerCase()) && !PLACEHOLDER.test(value), `${key} is weak or a placeholder`);
    if (seen.has(value)) fail(false, `${key} reuses the same value as ${seen.get(value)}`);
    else seen.set(value, key);
  }
  const aesKey = val(env, 'PAYMENT_AES_KEY');
  const aesIv = val(env, 'PAYMENT_AES_IV');
  if (aesKey) fail([16, 32].includes(decodeAes(aesKey).length), 'PAYMENT_AES_KEY must decode to 16 or 32 bytes');
  if (aesIv) fail(decodeAes(aesIv).length === 16, 'PAYMENT_AES_IV must decode to 16 bytes');

  const foreign = val(env, 'FOREIGN_SECRET_FINGERPRINTS')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  fail(foreign.length > 0, 'FOREIGN_SECRET_FINGERPRINTS must list the other brand\'s secret fingerprints');
  fail(foreign.every((f) => /^[0-9a-f]{64}$/.test(f)), 'FOREIGN_SECRET_FINGERPRINTS must be SHA-256 hex digests');
  const foreignSet = new Set(foreign);
  for (const key of FINGERPRINTED_SECRETS) {
    const value = val(env, key);
    if (value && foreignSet.has(fingerprint(value))) fail(false, `${key} reuses another brand's secret`);
  }

  for (const key of SCOPED_KEYS) {
    const value = val(env, key);
    if (value && SELORG.test(value)) fail(false, `${key} references Selorg`);
  }
  for (const key of ['MONGO_URI', 'REDIS_URL', 'API_BASE_URL', 'CUSTOMER_WEB_URL', 'ALLOWED_ORIGINS', ...BUCKET_KEYS, 'MEDIA_CDN_BASE', 'FIREBASE_PROJECT_ID']) {
    const value = val(env, key);
    if (value && PLACEHOLDER.test(value)) need(false, `${key} is a placeholder`);
  }

  // MongoDB
  const mongo = val(env, 'MONGO_URI');
  if (!mongo) fail(false, 'MONGO_URI is required');
  else {
    const url = parseUrl(mongo);
    if (!url || !/^mongodb(\+srv)?:$/.test(url.protocol)) fail(false, 'MONGO_URI must be a mongodb:// or mongodb+srv:// URI');
    else {
      fail(Boolean(url.username) && Boolean(url.password), 'MONGO_URI must include a database user and password');
      const db = decodeURIComponent(url.pathname.replace(/^\//, ''));
      fail(Boolean(db), 'MONGO_URI must name the Sodakku database');
      if (db) fail(/sodakku/i.test(db), 'MONGO_URI database name must be a Sodakku database');
      if (production) need(!isLocalHost(url.hostname), 'MONGO_URI must not point at a local host in production');
    }
  }
  if (val(env, 'MONGODB_USERNAME') || val(env, 'MONGODB_PASSWORD')) {
    warnings.push('MONGODB_USERNAME / MONGODB_PASSWORD are not read by the backend; credentials belong in MONGO_URI');
  }

  // Redis
  const redisUrl = val(env, 'REDIS_URL');
  const redisOff = truthy(val(env, 'DISABLE_REDIS'));
  if (production) {
    fail(!redisOff, 'DISABLE_REDIS must be false in production');
    fail(Boolean(redisUrl), 'REDIS_URL is required in production');
  } else if (!redisUrl) {
    warnings.push('REDIS_URL is not set; development uses in-memory fallbacks');
  }
  if (redisUrl) {
    const url = parseUrl(redisUrl);
    if (!url || !/^rediss?:$/.test(url.protocol)) fail(false, 'REDIS_URL must be a redis:// or rediss:// URI');
    else if (production) {
      fail(Boolean(url.password), 'REDIS_URL must include a password in production');
      need(url.protocol === 'rediss:', 'REDIS_URL should use rediss:// (TLS) in production');
    }
  }

  // URLs
  for (const key of ['API_BASE_URL', 'PUBLIC_API_URL', 'PUBLIC_BASE_URL', 'CUSTOMER_WEB_URL', 'FRONTEND_URL']) {
    const value = val(env, key);
    if (!value) {
      need(false, `${key} is required`);
      continue;
    }
    const url = parseUrl(value);
    if (!url) {
      fail(false, `${key} is not a URL`);
      continue;
    }
    if (production) {
      fail(url.protocol === 'https:', `${key} must use https in production`);
      fail(isSodakkuHost(url.hostname), `${key} must be on sodakku.com in production`);
    } else {
      fail(isSodakkuHost(url.hostname) || isLocalHost(url.hostname), `${key} must be on sodakku.com or a local host`);
    }
  }
  const origins = val(env, 'ALLOWED_ORIGINS').split(',').map((s) => s.trim()).filter(Boolean);
  need(origins.length > 0, 'ALLOWED_ORIGINS is required');
  for (const origin of origins) {
    const url = parseUrl(origin);
    if (!url) fail(false, 'ALLOWED_ORIGINS contains an invalid origin');
    else if (production) fail(url.protocol === 'https:' && isSodakkuHost(url.hostname), 'ALLOWED_ORIGINS must be https Sodakku origins in production');
  }
  if (production) {
    need(origins.some((o) => parseUrl(o)?.hostname === 'admin.sodakku.com'), 'ALLOWED_ORIGINS should include https://admin.sodakku.com');
  }

  // Payments
  const worldlineOn = truthy(val(env, 'WORLDLINE_ENABLED'));
  const merchant = ['WORLDLINE_MERCHANT_ID', 'WORLDLINE_MERCHANT_CODE', 'WORLDLINE_SCHEME_CODE', 'WORLDLINE_SALT'];
  if (worldlineOn) {
    for (const key of merchant) fail(Boolean(val(env, key)) && !PLACEHOLDER.test(val(env, key)), `${key} is required when WORLDLINE_ENABLED is on`);
  } else {
    warnings.push('WORLDLINE_ENABLED is off; online payments are disabled until Sodakku merchant credentials exist');
  }
  if (production) {
    fail(!truthy(val(env, 'OTP_DEV_MODE')), 'OTP_DEV_MODE must be off in production');
    fail(!truthy(val(env, 'ALLOW_CUSTOMER_TEST_OTP')), 'ALLOW_CUSTOMER_TEST_OTP must be off in production');
    fail(!truthy(val(env, 'ALLOW_ADMIN_TEST_OTP')), 'ALLOW_ADMIN_TEST_OTP must be off in production');
    fail(!truthy(val(env, 'ALLOW_LOCAL_PAYNIMO_REDIRECT')), 'ALLOW_LOCAL_PAYNIMO_REDIRECT must be off in production');
    fail(!truthy(val(env, 'PAYMENT_STANDALONE_INITIATE')), 'PAYMENT_STANDALONE_INITIATE must be off in production');
  }

  // AWS
  fail(val(env, 'AWS_REGION') === 'ap-south-1', 'AWS_REGION must be ap-south-1');
  const awsId = val(env, 'AWS_ACCESS_KEY_ID');
  const awsSecret = val(env, 'AWS_SECRET_ACCESS_KEY');
  fail(Boolean(awsId) === Boolean(awsSecret), 'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set together');
  if (!awsId && !awsSecret) {
    warnings.push('AWS access keys are empty; Sodakku uploads use the IAM/default AWS credential chain');
  }
  const buckets = new Set();
  for (const key of BUCKET_KEYS) {
    const bucket = val(env, key);
    need(Boolean(bucket), `${key} is required`);
    if (!bucket) continue;
    fail(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket), `${key} is not a valid S3 bucket name`);
    need(/sodakku/.test(bucket), `${key} should be a Sodakku bucket`);
    if (buckets.has(bucket) && key !== 'AWS_S3_BUCKET_CUSTOMER_AVATARS') warnings.push(`${key} shares a bucket with another role`);
    buckets.add(bucket);
  }
  const cdn = val(env, 'MEDIA_CDN_BASE') || val(env, 'CDN_BASE_URL');
  need(Boolean(cdn), 'MEDIA_CDN_BASE is required');
  if (cdn) {
    const url = parseUrl(cdn);
    need(Boolean(url && url.protocol === 'https:' && isSodakkuHost(url.hostname)), 'MEDIA_CDN_BASE should be an https Sodakku CDN origin');
  }

  // Firebase
  const fb = ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'];
  const fbSet = fb.filter((k) => val(env, k));
  if (fbSet.length && fbSet.length < fb.length) fail(false, 'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be set together');
  need(fbSet.length === fb.length, 'Firebase service account (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY) is required for push');
  const fbEmail = val(env, 'FIREBASE_CLIENT_EMAIL');
  const fbProject = val(env, 'FIREBASE_PROJECT_ID');
  if (fbEmail && fbProject) fail(fbEmail.endsWith(`@${fbProject}.iam.gserviceaccount.com`), 'FIREBASE_CLIENT_EMAIL must belong to FIREBASE_PROJECT_ID');
  const fbKey = val(env, 'FIREBASE_PRIVATE_KEY');
  if (fbKey) fail(fbKey.includes('BEGIN PRIVATE KEY'), 'FIREBASE_PRIVATE_KEY must be a PEM private key');
  if (!val(env, 'GOOGLE_MAPS_API_KEY')) {
    warnings.push('GOOGLE_MAPS_API_KEY is empty; OSM fallback stays active and Google geocoding stays disabled');
  }

  // Web push
  const vapidPub = val(env, 'WEB_PUSH_VAPID_PUBLIC_KEY');
  const vapidPriv = val(env, 'WEB_PUSH_VAPID_PRIVATE_KEY');
  fail(Boolean(vapidPub) && Boolean(vapidPriv), 'WEB_PUSH_VAPID_PUBLIC_KEY and WEB_PUSH_VAPID_PRIVATE_KEY are required');
  if (vapidPub && vapidPriv) fail(vapidPairMatches(vapidPub, vapidPriv), 'WEB_PUSH_VAPID keys are not a matching P-256 pair');
  const contact = val(env, 'WEB_PUSH_CONTACT_EMAIL');
  fail(Boolean(contact), 'WEB_PUSH_CONTACT_EMAIL is required');
  if (contact) {
    fail(/^(mailto:)?[^@\s]+@[^@\s]+$/i.test(contact), 'WEB_PUSH_CONTACT_EMAIL must be an email or mailto: address');
    need(!PLACEHOLDER.test(contact), 'WEB_PUSH_CONTACT_EMAIL is a placeholder');
  }

  // Email
  const smtp = Boolean(val(env, 'EMAIL_HOST') && val(env, 'EMAIL_USER') && val(env, 'EMAIL_PASS'));
  const resend = Boolean(val(env, 'RESEND_API_KEY'));
  need(smtp || resend, 'An email provider is required (SMTP EMAIL_HOST/EMAIL_USER/EMAIL_PASS or RESEND_API_KEY)');
  const from = val(env, 'EMAIL_FROM');
  need(Boolean(from), 'EMAIL_FROM is required');
  if (from) need(/@([a-z0-9-]+\.)*sodakku\.com\b/i.test(from), 'EMAIL_FROM should be on sodakku.com');
  const port = val(env, 'EMAIL_PORT');
  if (port) fail(['465', '587', '25', '2525'].includes(port), 'EMAIL_PORT must be 465, 587, 25 or 2525');
  const host = val(env, 'EMAIL_HOST');
  if (host) need(isSodakkuHost(host) || /secureserver\.net$/i.test(host), 'EMAIL_HOST should be the Sodakku mail host');

  // SMS
  const sms = val(env, 'SMS_VENDOR_URL');
  let approvedSharedSms = false;
  const altSms = Boolean(val(env, 'MSG91_AUTH_KEY') || val(env, 'FAST2SMS_API_KEY') || val(env, 'TWILIO_AUTH_TOKEN'));
  need(Boolean(sms || altSms), 'An SMS provider is required');
  if (sms) {
    const url = parseUrl(sms);
    if (!url) fail(false, 'SMS_VENDOR_URL is not a URL');
    else {
      fail(url.protocol === 'https:', 'SMS_VENDOR_URL must use https');
      const sender = url.searchParams.get('sender') || '';
      const templateId = url.searchParams.get('t_id') || '';
      approvedSharedSms = sender === APPROVED_SHARED_SMS.sender && templateId === APPROVED_SHARED_SMS.templateId;
      need(Boolean(sender), 'SMS_VENDOR_URL needs a DLT sender (sender=)');
      if (sender) {
        fail(approvedSharedSms || !SHARED_SMS_SENDERS.has(sender.toUpperCase()), 'SMS sender is the Selorg sender ID');
        fail(/^[A-Za-z]{6}$/.test(sender), 'SMS sender must be a 6-letter DLT sender ID');
      }
      need(Boolean(templateId), 'SMS_VENDOR_URL needs the DLT template id (t_id=)');
      if (templateId) fail(/^\d{10,}$/.test(templateId), 'SMS DLT template id (t_id) must be numeric');
      fail(Boolean(url.searchParams.get('user')) && Boolean(url.searchParams.get('pass')), 'SMS_VENDOR_URL must include the Sodakku SMS user and password');
    }
  }
  const template = val(env, 'SMS_MESSAGE_TEMPLATE');
  need(Boolean(template), 'SMS_MESSAGE_TEMPLATE is required');
  if (template) {
    fail(/\{otp\}|\{#var#\}/i.test(template), 'SMS_MESSAGE_TEMPLATE must contain {otp}');
    if (approvedSharedSms) {
      const normalized = template.replace(/\{#var#\}|\{otp\}/gi, '{otp}');
      fail(normalized === APPROVED_SHARED_SMS.text, 'SMS_MESSAGE_TEMPLATE must match the registered EVOLGN DLT template');
      warnings.push('SMS uses the shared EVOLGN sender; OTP messages do not name Sodakku');
    } else {
      fail(/sodakku/i.test(template), 'SMS_MESSAGE_TEMPLATE must name Sodakku');
    }
  }
  if (val(env, 'SMS_USERNAME') || val(env, 'SMS_PASSWORD')) {
    warnings.push('SMS_USERNAME / SMS_PASSWORD are not read; credentials belong in SMS_VENDOR_URL');
  }
  if (production) fail(!truthy(val(env, 'OTP_DEV_MODE')), 'OTP_DEV_MODE must be off in production');

  const mapsKey = val(env, 'GOOGLE_MAPS_API_KEY');
  const mapsFingerprint = val(env, 'SELORG_MAPS_KEY_FINGERPRINT').toLowerCase();
  if (mapsKey && mapsFingerprint && fingerprint(mapsKey) === mapsFingerprint) {
    fail(false, 'GOOGLE_MAPS_API_KEY matches the Selorg Maps key fingerprint');
  }

  if (val(env, 'DIDIT_API_KEY') || val(env, 'DIDIT_CLIENT_SECRET')) {
    warnings.push('DIDIT_* values are stored but no backend code reads them');
  }
  if (val(env, 'SODAKKU_UNSPECIFIED_SECRET')) {
    warnings.push('SODAKKU_UNSPECIFIED_SECRET is stored but no backend code reads it');
  }

  return { production, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

export function loadEnvFile(file) {
  return dotenv.parse(fs.readFileSync(file, 'utf8'));
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function plistString(xml, key) {
  const match = xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`));
  return match ? match[1].trim() : '';
}

function androidPackages(jsonText) {
  try {
    const data = JSON.parse(jsonText);
    return (data.client || [])
      .map((client) => client?.client_info?.android_client_info?.package_name)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function androidProjectId(jsonText) {
  try {
    return String(JSON.parse(jsonText)?.project_info?.project_id || '');
  } catch {
    return '';
  }
}

/**
 * Native Firebase IDs, brand placeholders, and optional Maps-key reuse.
 * Secret values are never returned.
 */
export function checkSodakkuWorkspace(env, workspaceRoot = path.resolve(root, '..')) {
  const errors = [];
  const warnings = [];
  const production = val(env, 'NODE_ENV').toLowerCase() === 'production';
  const record = (message) => {
    if (production) errors.push(message);
    else warnings.push(message);
  };

  const brandFile = path.join(root, 'src/config/brand.ts');
  const brandText = readIfExists(brandFile);
  if (brandText) {
    if (/SODAKKU_PLACEHOLDER/.test(brandText)) record('Sodakku brand profile still has SODAKKU_PLACEHOLDER values');
    const pendingBlocks = [...brandText.matchAll(/pendingApprovals:\s*\[([\s\S]*?)\]/g)];
    if (pendingBlocks.some((block) => /['"`]/.test(block[1]))) {
      record('Sodakku brand profile still has pending approvals');
    }
  }

  const checks = [
    {
      label: 'Customer Android Firebase',
      file: path.join(workspaceRoot, 'Selorg-CustomerApp-V2.0/android/app/src/sodakku/google-services.json'),
      expectId: 'com.sodakku.customer',
      kind: 'android',
    },
    {
      label: 'Customer iOS Firebase',
      file: path.join(workspaceRoot, 'Selorg-CustomerApp-V2.0/ios/Sodakku/GoogleService-Info.plist'),
      expectId: 'com.sodakku.customer',
      kind: 'ios',
    },
    {
      label: 'Rider Android Firebase',
      file: path.join(workspaceRoot, 'selorg-rider-app/android/app/src/sodakku/google-services.json'),
      expectId: 'com.sodakku.riderapp',
      kind: 'android',
    },
    {
      label: 'Rider iOS Firebase',
      file: path.join(workspaceRoot, 'selorg-rider-app/ios/Sodakku/GoogleService-Info.plist'),
      expectId: 'com.sodakku.riderapp',
      kind: 'ios',
    },
  ];

  for (const check of checks) {
    const text = readIfExists(check.file);
    if (!text) {
      record(`${check.label} file is missing`);
      continue;
    }
    const projectId = check.kind === 'android' ? androidProjectId(text) : plistString(text, 'PROJECT_ID');
    if (projectId === 'selorg-15948') record(`${check.label} uses the Selorg Firebase project`);
    if (check.kind === 'android') {
      const packages = androidPackages(text);
      if (!packages.includes(check.expectId)) {
        record(`${check.label} does not register ${check.expectId}`);
      }
    } else {
      const bundleId = plistString(text, 'BUNDLE_ID');
      if (bundleId !== check.expectId) record(`${check.label} bundle ID is not ${check.expectId}`);
    }
  }

  const mapsKey = val(env, 'GOOGLE_MAPS_API_KEY');
  const selorgEnv = path.join(root, '.env');
  if (mapsKey && fs.existsSync(selorgEnv)) {
    const selorgMaps = String(dotenv.parse(fs.readFileSync(selorgEnv, 'utf8')).GOOGLE_MAPS_API_KEY || '').trim();
    if (selorgMaps && selorgMaps === mapsKey) {
      errors.push('GOOGLE_MAPS_API_KEY reuses the Selorg Maps key');
    }
  }

  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

export function checkSodakkuReadiness(env, workspaceRoot) {
  const envResult = checkSodakkuEnv(env);
  const workspace = checkSodakkuWorkspace(env, workspaceRoot);
  return {
    production: envResult.production,
    errors: [...new Set([...envResult.errors, ...workspace.errors])],
    warnings: [...new Set([...envResult.warnings, ...workspace.warnings])],
  };
}

function main() {
  const envFile = path.resolve(root, argValue('--env') || '.env.sodakku');
  if (!fs.existsSync(envFile)) {
    console.error(`Env file not found: ${path.basename(envFile)}`);
    process.exit(2);
  }
  const env = loadEnvFile(envFile);
  const result = checkSodakkuReadiness(env);
  console.log(`Sodakku preflight: ${path.basename(envFile)} (${result.production ? 'production' : 'development'})`);
  for (const w of result.warnings) console.log(`  WARN  ${w}`);
  for (const e of result.errors) console.log(`  ERROR ${e}`);
  console.log(result.errors.length ? `FAILED (${result.errors.length} error(s))` : 'OK');
  process.exit(result.errors.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
