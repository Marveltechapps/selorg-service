import { BRAND_PROFILES, type BrandProfile } from './brand';
import {
  BRAND_MARKER_COLLECTION,
  collectBrandEnvironmentIssues,
  foreignRedisSentinelKeys,
  secretFingerprint,
  verifyDatabaseBrand,
  verifyRedisBrand,
  type BrandMarkerDb,
} from './brand-isolation';

const selorg = BRAND_PROFILES.selorg;
const sodakku = BRAND_PROFILES.sodakku;

/** Sodakku profile with every placeholder and approval resolved (simulates approved values). */
const approvedSodakku: BrandProfile = {
  ...sodakku,
  domains: {
    primary: 'sodakku.example',
    customerWebUrl: 'https://www.sodakku.example',
    apiBaseUrl: 'https://api.sodakku.example',
    adminOrigins: ['https://admin.sodakku.example'],
  },
  pendingApprovals: [],
};

const silentLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

/** A complete, valid Sodakku production environment. */
function sodakkuProdEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    APP_BRAND: 'sodakku',
    MONGO_URI: 'mongodb+srv://app:pw@sodakku-cluster.example.net/sodakku',
    REDIS_URL: 'redis://sodakku-redis.example.net:6379',
    AWS_S3_BUCKET_PRODUCT_IMAGES: 'sodakku-product-images',
    AWS_S3_BUCKET_PICKER_PROFILE: 'sodakku-picker-profile',
    AWS_S3_BUCKET_RIDER_PROFILE: 'sodakku-rider-profile',
    AWS_S3_BUCKET_FINANCE_DOCUMENTS: 'sodakku-finance-documents',
    AWS_S3_BUCKET_COMPLIANCE: 'sodakku-compliance-documents',
    AWS_S3_BUCKET_SUPPORT: 'sodakku-support-attachments',
    AWS_S3_BUCKET_PICKER_DOCUMENTS: 'sodakku-picker-documents',
    AWS_S3_BUCKET: 'sodakku-assets',
    ALLOWED_ORIGINS: 'https://admin.sodakku.example',
    CUSTOMER_WEB_URL: 'https://www.sodakku.example',
    WORLDLINE_RETURN_URL: 'https://api.sodakku.example/api/v1/customer/payments/worldline/return',
    EMAIL_FROM: '"Sodakku" <no-reply@sodakku.example>',
    JWT_SECRET: 'a'.repeat(40),
    CUSTOMER_JWT_SECRET: 'b'.repeat(40),
    PICKER_JWT_SECRET: 'c'.repeat(40),
    ...overrides,
  } as NodeJS.ProcessEnv;
}

describe('collectBrandEnvironmentIssues — brand selection', () => {
  it('Selorg production without APP_BRAND only warns (current Selorg deploys keep working)', () => {
    const issues = collectBrandEnvironmentIssues({ NODE_ENV: 'production' } as NodeJS.ProcessEnv);
    expect(issues.errors).toEqual([]);
    expect(issues.warnings.join(' ')).toMatch(/APP_BRAND is not set/);
  });

  it('a real Selorg production environment passes', () => {
    const issues = collectBrandEnvironmentIssues({
      NODE_ENV: 'production',
      APP_BRAND: 'selorg',
      MONGO_URI: 'mongodb+srv://u:p@selorg-cluster.mongodb.net/selorg',
      AWS_S3_BUCKET_PRODUCT_IMAGES: 'selorg-product-images',
      ALLOWED_ORIGINS: 'https://dashboard.selorg.com',
      WORLDLINE_WEB_APP_URL: 'https://www.selorg.com',
      FIREBASE_PROJECT_ID: 'selorg-15948',
      EMAIL_FROM: '"Selorg" <admin@selorg.com>',
      MSG91_SENDER: 'SELORG',
    } as NodeJS.ProcessEnv);
    expect(issues.errors).toEqual([]);
  });

  it('an unknown APP_BRAND is fatal in every environment', () => {
    for (const NODE_ENV of ['production', 'development']) {
      const issues = collectBrandEnvironmentIssues({ NODE_ENV, APP_BRAND: 'sodaku' } as NodeJS.ProcessEnv);
      expect(issues.errors.join(' ')).toMatch(/not a supported brand/);
    }
  });
});

describe('collectBrandEnvironmentIssues — Sodakku production', () => {
  it('reports the remaining placeholders and pending approvals (current state)', () => {
    const { errors } = collectBrandEnvironmentIssues(sodakkuProdEnv());
    expect(errors.join('\n')).toMatch(/placeholder values/);
    expect(errors.join('\n')).toMatch(/pending approvals/);
  });

  it.each([
    ['MONGO_URI', 'mongodb+srv://u:p@selorg-cluster.mongodb.net/selorg'],
    ['REDIS_URL', 'redis://selorg-redis.internal:6379'],
    ['AWS_S3_BUCKET_PRODUCT_IMAGES', 'selorg-product-images'],
    ['CDN_BASE_URL', 'https://cdn.selorg.com'],
    ['ALLOWED_ORIGINS', 'https://admin.sodakku.example,https://dashboard.selorg.com'],
    ['WORLDLINE_RETURN_URL', 'https://api.selorg.com/api/v1/customer/payments/worldline/return'],
    ['WORLDLINE_WEB_APP_URL', 'https://www.selorg.com'],
    ['FIREBASE_PROJECT_ID', 'selorg-15948'],
    ['EMAIL_FROM', '"Selorg" <admin@selorg.com>'],
    ['MSG91_SENDER', 'SELORG'],
    ['CUSTOMER_APP_NAME', 'Selorg'],
  ])('refuses %s pointing at Selorg', (key, value) => {
    const { errors } = collectBrandEnvironmentIssues(sodakkuProdEnv({ [key]: value }));
    expect(errors.join('\n')).toContain(`${key} references another brand`);
  });

  it.each([
    'AWS_S3_BUCKET_PRODUCT_IMAGES',
    'ALLOWED_ORIGINS',
    'CUSTOMER_WEB_URL',
    'WORLDLINE_RETURN_URL',
    'EMAIL_FROM',
    'CUSTOMER_JWT_SECRET',
    'PICKER_JWT_SECRET',
  ])('requires %s (no shared fallback)', (key) => {
    const { errors } = collectBrandEnvironmentIssues(sodakkuProdEnv({ [key]: undefined }));
    expect(errors.join('\n')).toContain(key);
    expect(errors.join('\n')).toMatch(/must be set/);
  });

  it('requires customer and picker JWT secrets to differ from the admin secret', () => {
    const { errors } = collectBrandEnvironmentIssues(sodakkuProdEnv({ CUSTOMER_JWT_SECRET: 'a'.repeat(40) }));
    expect(errors.join('\n')).toMatch(/CUSTOMER_JWT_SECRET must differ from JWT_SECRET/);
  });

  it('refuses a secret that matches a Selorg secret fingerprint', () => {
    const selorgSecret = 'selorg-production-jwt-secret-value-0123456789';
    const { errors } = collectBrandEnvironmentIssues(
      sodakkuProdEnv({ JWT_SECRET: selorgSecret, FOREIGN_SECRET_FINGERPRINTS: secretFingerprint(selorgSecret) }),
    );
    expect(errors.join('\n')).toMatch(/JWT_SECRET reuses a secret of another brand/);
  });

  it('outside production the same problems are warnings, not errors', () => {
    const issues = collectBrandEnvironmentIssues(
      sodakkuProdEnv({ NODE_ENV: 'development', MONGO_URI: 'mongodb://127.0.0.1:27017/selorg' }),
    );
    expect(issues.errors).toEqual([]);
    expect(issues.warnings.join('\n')).toMatch(/MONGO_URI references another brand/);
  });

  it('a Selorg deployment refuses Sodakku infrastructure', () => {
    const { errors } = collectBrandEnvironmentIssues({
      NODE_ENV: 'production',
      APP_BRAND: 'selorg',
      MONGO_URI: 'mongodb+srv://u:p@sodakku-cluster.example.net/sodakku',
    } as NodeJS.ProcessEnv);
    expect(errors.join('\n')).toMatch(/MONGO_URI references another brand \("sodakku"\)/);
  });
});

function fakeDb(state: { marker?: Record<string, unknown> | null; counts?: Record<string, number>; failRead?: boolean }) {
  const inserted: Record<string, unknown>[] = [];
  const db: BrandMarkerDb = {
    collection(name: string) {
      return {
        async findOne() {
          if (name === BRAND_MARKER_COLLECTION && state.failRead) throw new Error('not authorized');
          return name === BRAND_MARKER_COLLECTION ? state.marker ?? null : null;
        },
        async insertOne(doc: Record<string, unknown>) {
          inserted.push({ collection: name, ...doc });
          return {};
        },
        async estimatedDocumentCount() {
          return state.counts?.[name] ?? 0;
        },
      };
    },
  };
  return { db, inserted };
}

describe('verifyDatabaseBrand', () => {
  const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;

  it('Selorg: unmarked database is accepted and never written to', async () => {
    const { db, inserted } = fakeDb({ marker: null, counts: { customer_orders: 1000 } });
    await expect(verifyDatabaseBrand(db, selorg, silentLog, prod)).resolves.toBeUndefined();
    expect(inserted).toEqual([]);
  });

  it('Selorg: a marker read failure does not stop Selorg', async () => {
    const { db } = fakeDb({ failRead: true });
    await expect(verifyDatabaseBrand(db, selorg, silentLog, prod)).resolves.toBeUndefined();
  });

  it('any brand: a database marked for another brand is fatal', async () => {
    await expect(verifyDatabaseBrand(fakeDb({ marker: { brand: 'sodakku' } }).db, selorg, silentLog, prod)).rejects.toThrow(
      /belongs to brand "sodakku"/,
    );
    await expect(verifyDatabaseBrand(fakeDb({ marker: { brand: 'selorg' } }).db, sodakku, silentLog, prod)).rejects.toThrow(
      /belongs to brand "selorg"/,
    );
  });

  it('Sodakku production: unmarked database without bootstrap flag is fatal', async () => {
    await expect(verifyDatabaseBrand(fakeDb({ marker: null }).db, sodakku, silentLog, prod)).rejects.toThrow(
      /BRAND_DB_BOOTSTRAP=true/,
    );
  });

  it('Sodakku bootstrap refuses a database that already has customers or orders (e.g. Selorg)', async () => {
    const env = { ...prod, BRAND_DB_BOOTSTRAP: 'true' } as NodeJS.ProcessEnv;
    const { db, inserted } = fakeDb({ marker: null, counts: { customer_orders: 52 } });
    await expect(verifyDatabaseBrand(db, sodakku, silentLog, env)).rejects.toThrow(/already has 52 document/);
    expect(inserted).toEqual([]);
  });

  it('Sodakku bootstrap claims an empty database once', async () => {
    const env = { ...prod, BRAND_DB_BOOTSTRAP: 'true' } as NodeJS.ProcessEnv;
    const { db, inserted } = fakeDb({ marker: null });
    await verifyDatabaseBrand(db, sodakku, silentLog, env);
    expect(inserted).toEqual([expect.objectContaining({ collection: BRAND_MARKER_COLLECTION, brand: 'sodakku' })]);
  });

  it('Sodakku: its own marker is accepted', async () => {
    await expect(
      verifyDatabaseBrand(fakeDb({ marker: { brand: 'sodakku' } }).db, sodakku, silentLog, prod),
    ).resolves.toBeUndefined();
  });

  it('Sodakku outside strict mode only warns on an unmarked database', async () => {
    const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv;
    await expect(verifyDatabaseBrand(fakeDb({ marker: null }).db, sodakku, silentLog, dev)).resolves.toBeUndefined();
    const strict = { NODE_ENV: 'staging', BRAND_ISOLATION_STRICT: 'true' } as NodeJS.ProcessEnv;
    await expect(verifyDatabaseBrand(fakeDb({ marker: null }).db, sodakku, silentLog, strict)).rejects.toThrow();
  });
});

describe('verifyRedisBrand', () => {
  const JOB_LEADER_KEY = 'selorg:jobs:leader';
  const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
  const redisWith = (keys: string[]) => ({
    eval: jest.fn(async (_script: string, _n: number, key: string) => (keys.includes(key) ? 1 : 0)),
  });

  it('checks the raw key of every other brand', () => {
    expect(foreignRedisSentinelKeys(sodakku, JOB_LEADER_KEY)).toEqual(['selorg:jobs:leader']);
    expect(foreignRedisSentinelKeys(selorg, JOB_LEADER_KEY)).toEqual(['sodakku:selorg:jobs:leader']);
  });

  it('Sodakku refuses a Redis that a Selorg deployment is using', async () => {
    await expect(
      verifyRedisBrand(redisWith(['selorg:jobs:leader']), sodakku, JOB_LEADER_KEY, silentLog, prod),
    ).rejects.toThrow(/shared with another brand/);
  });

  it('Sodakku accepts its own Redis', async () => {
    await expect(
      verifyRedisBrand(redisWith(['sodakku:selorg:jobs:leader']), sodakku, JOB_LEADER_KEY, silentLog, prod),
    ).resolves.toBeUndefined();
  });

  it('Selorg only logs (a Sodakku misconfiguration can never stop Selorg)', async () => {
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    await expect(
      verifyRedisBrand(redisWith(['sodakku:selorg:jobs:leader']), selorg, JOB_LEADER_KEY, log, prod),
    ).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalled();
  });
});

describe('.env.sodakku.example', () => {
  it('has no Selorg value and sets APP_BRAND=sodakku', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const text = fs.readFileSync(path.resolve(__dirname, '../../.env.sodakku.example'), 'utf8');
    const assignments = text
      .split(/\r?\n/)
      .map((line) => line.replace(/^#\s*/, '').trim())
      .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line));
    expect(assignments.length).toBeGreaterThan(40);
    expect(assignments.filter((line) => /selorg/i.test(line))).toEqual([]);
    expect(assignments).toContain('APP_BRAND=sodakku');
  });
});

describe('approved Sodakku profile (simulated) passes once real values exist', () => {
  it('has no placeholder errors when all values are approved', async () => {
    // Guards against the check being impossible to satisfy once real values are supplied.
    const { findPlaceholderFields } = await import('./brand');
    const leftover = findPlaceholderFields({
      ...approvedSodakku,
      contact: {
        ...approvedSodakku.contact,
        supportEmail: 'support@sodakku.example',
        supportPhone: '+910000000000',
        workforceSupportEmail: 'support@sodakku.example',
        workforceSupportPhone: '+910000000000',
        emailFrom: '"Sodakku" <no-reply@sodakku.example>',
        emailReplyTo: 'support@sodakku.example',
        webPushContact: 'mailto:support@sodakku.example',
      },
      legal: { entityName: 'Example Legal Entity', registeredAddress: 'Example Address' },
      storeListings: { playStoreUrl: 'https://play.example', appStoreUrl: 'https://apps.example' },
      upiMerchantName: 'Example',
    });
    expect(leftover).toEqual([]);
  });
});
