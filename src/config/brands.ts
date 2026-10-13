import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import { resolveBrandConfig, type ResolvedBrandConfig } from './brandEnvMatrix';

/**
 * Brand registry for the single shared backend.
 *
 * Selorg is the process configuration (`process.env`, loaded by config/env.ts) and stays the
 * default for every request. Partner brands read their own env file into an isolated object that
 * is never merged into `process.env`, so loading Sodakku can never change Selorg's runtime.
 *
 * This module only describes configuration. It does not route data: every model is bound to the
 * one default Mongo connection, so no request is served with a partner brand's database yet.
 */
export const BRAND_KEYS = ['selorg', 'sodakku'] as const;
export type BrandKey = (typeof BRAND_KEYS)[number];
export const DEFAULT_BRAND: BrandKey = 'selorg';

export type BrandEnvSource = 'process' | 'file' | 'missing';

export interface BrandEnv {
  key: BrandKey;
  source: BrandEnvSource;
  /** Basename only; never a value. */
  file: string | null;
  values: Readonly<Record<string, string>>;
}

const rootDir = path.resolve(__dirname, '../..');

export function isBrandKey(value: unknown): value is BrandKey {
  return typeof value === 'string' && (BRAND_KEYS as readonly string[]).includes(value);
}

function brandEnvPath(key: Exclude<BrandKey, 'selorg'>, env: NodeJS.ProcessEnv = process.env): string {
  const override = env[`${key.toUpperCase()}_ENV_PATH`];
  return override ? path.resolve(override) : path.resolve(rootDir, `.env.${key}`);
}

function selorgValues(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

/**
 * Selorg reads the live process env. A partner brand reads `.env.<brand>` (or `<BRAND>_ENV_PATH`);
 * when that file is missing the brand has no values at all — nothing is inherited from Selorg.
 */
export function loadBrandEnv(key: BrandKey, env: NodeJS.ProcessEnv = process.env): BrandEnv {
  if (key === 'selorg') {
    return { key, source: 'process', file: null, values: Object.freeze(selorgValues(env)) };
  }
  const file = brandEnvPath(key, env);
  if (!fs.existsSync(file)) {
    return { key, source: 'missing', file: null, values: Object.freeze({}) };
  }
  return { key, source: 'file', file: path.basename(file), values: Object.freeze(dotenv.parse(fs.readFileSync(file))) };
}

export type EnvCategory =
  | 'database'
  | 'auth'
  | 'firebase'
  | 'maps'
  | 'otp_sms'
  | 'payments'
  | 'email'
  | 'storage'
  | 'cors_hosts'
  | 'cache_queue'
  | 'logistics'
  | 'brand'
  | 'other';

const CATEGORY_RULES: [EnvCategory, RegExp][] = [
  ['brand', /^(BRAND_|CUSTOMER_APP_NAME$|RIDER_UPI_PAYEE)/],
  ['database', /(MONGO|DATABASE|DB_)/],
  ['firebase', /(FIREBASE|FCM|GOOGLE_APPLICATION|VAPID|WEB_PUSH|WEBPUSH)/],
  ['maps', /(MAPS|GEOCOD|PLACES|GOOGLE_API)/],
  ['otp_sms', /(OTP|SMS|TWILIO|MSG91|FAST2SMS|WHATSAPP|EXOTEL|CALL_MASK)/],
  ['payments', /(WORLDLINE|PAYNIMO|PAYMENT|RAZORPAY|MERCHANT|UPI|REFUND|PAYOUT)/],
  ['email', /(SMTP|MAIL|SES_|EMAIL|RESEND)/],
  ['storage', /(AWS|S3|BUCKET|UPLOAD|CDN)/],
  ['auth', /(JWT|SESSION|COOKIE|AUTH_|ADMIN_PASS|BCRYPT|ENCRYPTION|CRYPTO|_SECRET$)/],
  ['cors_hosts', /(ORIGIN|CORS|URL$|_HOST$|DOMAIN|BASE_URL|FRONTEND|REDIRECT)/],
  ['cache_queue', /(REDIS|CACHE|QUEUE)/],
  ['logistics', /(PORTER|LOGISTICS|SHADOWFAX|DUNZO|BORZO)/],
];

export function categorize(name: string): EnvCategory {
  for (const [category, rule] of CATEGORY_RULES) if (rule.test(name)) return category;
  return 'other';
}

export interface BrandEnvReport {
  key: BrandKey;
  source: BrandEnvSource;
  file: string | null;
  /** Names whose value is byte-identical to Selorg's: Selorg configuration, not partner credentials. */
  inheritedFromSelorg: string[];
  /** Names whose value differs from Selorg's. */
  brandSpecific: string[];
  /** Names Selorg's file defines that the partner file does not. */
  missing: string[];
  inheritedByCategory: Partial<Record<EnvCategory, string[]>>;
  problems: string[];
}

/** Names that must never be shared: a shared value lets one brand's tokens or data reach the other. */
const MUST_DIFFER = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'CUSTOMER_JWT_SECRET', 'ADMIN_JWT_SECRET', 'MONGO_URI', 'MONGODB_URI'];

function mongoDbName(uri: string | undefined): string {
  if (!uri) return '';
  const m = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/.exec(uri.trim());
  return m?.[1] ?? '';
}

/**
 * Compares a partner brand against Selorg by NAME. `selorgFileValues` should be Selorg's own env
 * file (not process.env, which also holds OS variables). Values are compared, never returned.
 */
export function brandEnvReport(brand: BrandEnv, selorgFileValues: Record<string, string>): BrandEnvReport {
  const inheritedFromSelorg: string[] = [];
  const brandSpecific: string[] = [];
  for (const name of Object.keys(brand.values)) {
    const value = brand.values[name];
    if (name in selorgFileValues && selorgFileValues[name] === value) inheritedFromSelorg.push(name);
    else brandSpecific.push(name);
  }
  const missing = brand.source === 'file' ? Object.keys(selorgFileValues).filter((n) => !(n in brand.values)) : [];

  const inheritedByCategory: Partial<Record<EnvCategory, string[]>> = {};
  for (const name of inheritedFromSelorg) (inheritedByCategory[categorize(name)] ??= []).push(name);

  const problems: string[] = [];
  if (brand.source === 'missing') {
    problems.push(`No .env.${brand.key} file: ${brand.key} has no configuration and cannot be served.`);
  }
  for (const name of MUST_DIFFER) {
    if (inheritedFromSelorg.includes(name)) problems.push(`${name} is shared with Selorg.`);
  }
  const uri = brand.values['MONGO_URI'] ?? brand.values['MONGODB_URI'];
  if (brand.source === 'file' && uri && !mongoDbName(uri)) {
    problems.push('MONGO_URI has no database name; the driver would default to the "test" database.');
  }
  if (!brand.values['BRAND_ORIGINS']) {
    problems.push('BRAND_ORIGINS is not set; no request is attributed to this brand.');
  }
  return { key: brand.key, source: brand.source, file: brand.file, inheritedFromSelorg, brandSpecific, missing, inheritedByCategory, problems };
}

/** Selorg's own env file, read without touching process.env. */
export function readSelorgEnvFile(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const prodFile = path.resolve(rootDir, '.env.production');
  const runningAsPartner = isBrandKey(env.BRAND_KEY) && env.BRAND_KEY !== DEFAULT_BRAND;
  const file =
    env.DOTENV_PATH && !runningAsPartner
      ? path.resolve(env.DOTENV_PATH)
      : env.NODE_ENV === 'production' && fs.existsSync(prodFile)
        ? prodFile
        : path.resolve(rootDir, '.env');
  return fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)) : {};
}

function parseOrigins(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((o) => o.trim().toLowerCase().replace(/\/+$/, ''))
    .filter(Boolean);
}

let originCache: Map<string, BrandKey> | null = null;

/** Exact-match origin → brand table built from each partner's BRAND_ORIGINS. Selorg is the fallback. */
export function brandOriginTable(env: NodeJS.ProcessEnv = process.env): Map<string, BrandKey> {
  const table = new Map<string, BrandKey>();
  for (const key of BRAND_KEYS) {
    if (key === DEFAULT_BRAND) continue;
    const brandEnv = loadBrandEnv(key, env);
    if (brandEnv.source !== 'file') continue;
    for (const origin of parseOrigins(brandEnv.values['BRAND_ORIGINS'])) table.set(origin, key);
  }
  return table;
}

export function resolveBrandForOrigin(origin: string | undefined | null, table?: Map<string, BrandKey>): BrandKey {
  if (!origin) return DEFAULT_BRAND;
  const t = table ?? (originCache ??= brandOriginTable());
  return t.get(origin.trim().toLowerCase().replace(/\/+$/, '')) ?? DEFAULT_BRAND;
}

const SELORG_DOMAIN = /(^|\.)selorg\.(com|in)$/i;

function normaliseHost(value: string | undefined | null): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
}

let hostCache: Map<string, BrandKey> | null = null;

/**
 * API hostname → brand from each partner's BRAND_API_HOSTS. Native apps send no Origin, so the
 * API host they call is how their requests are attributed. Selorg domains are never accepted.
 */
export function brandHostTable(env: NodeJS.ProcessEnv = process.env): Map<string, BrandKey> {
  const table = new Map<string, BrandKey>();
  for (const key of BRAND_KEYS) {
    if (key === DEFAULT_BRAND) continue;
    const brandEnv = loadBrandEnv(key, env);
    if (brandEnv.source !== 'file') continue;
    for (const raw of (brandEnv.values['BRAND_API_HOSTS'] ?? '').split(',')) {
      const host = normaliseHost(raw);
      if (host && !SELORG_DOMAIN.test(host)) table.set(host, key);
    }
  }
  return table;
}

/**
 * Brand for a request from its Origin and Host, matched exactly against server-side tables.
 * Returns null when they name two different partner brands. A client-supplied brand header or
 * query is never consulted.
 */
export function resolveBrandForRequest(
  origin: string | undefined | null,
  host: string | undefined | null,
  tables?: { origins?: Map<string, BrandKey>; hosts?: Map<string, BrandKey> },
): BrandKey | null {
  const byOrigin = resolveBrandForOrigin(origin, tables?.origins);
  const hosts = tables?.hosts ?? (hostCache ??= brandHostTable());
  const byHost = hosts.get(normaliseHost(host)) ?? DEFAULT_BRAND;
  if (byOrigin !== DEFAULT_BRAND && byHost !== DEFAULT_BRAND && byOrigin !== byHost) return null;
  return byOrigin !== DEFAULT_BRAND ? byOrigin : byHost;
}

const resolvedCache = new Map<BrandKey, ResolvedBrandConfig>();

/** Partner configuration after the env matrix is applied (see brandEnvMatrix.ts). Cached per process. */
export function getResolvedBrandConfig(key: Exclude<BrandKey, 'selorg'>, env: NodeJS.ProcessEnv = process.env): ResolvedBrandConfig {
  const hit = resolvedCache.get(key);
  if (hit) return hit;
  const brandEnv = loadBrandEnv(key, env);
  const resolved = resolveBrandConfig(key, brandEnv.source === 'file' ? { ...brandEnv.values } : null, readSelorgEnvFile(env));
  resolvedCache.set(key, resolved);
  return resolved;
}

/** For tests. */
export function resetBrandOriginCache(): void {
  originCache = null;
  hostCache = null;
  resolvedCache.clear();
}
