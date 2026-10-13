import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-mw-test-'));
const envFile = path.join(tmp, '.env.sodakku');
fs.writeFileSync(
  envFile,
  'BRAND_KEY=sodakku\nBRAND_ORIGINS=https://shop.sodakku.test\nBRAND_API_HOSTS=api.sodakku.test, api.selorg.com\n',
);
process.env.SODAKKU_ENV_PATH = envFile;

// eslint-disable-next-line import/first
import { brandContext, socketBrand } from './brand.middleware';
// eslint-disable-next-line import/first
import { cacheKeyPrefix } from './cache.middleware';
// eslint-disable-next-line import/first
import { resetBrandOriginCache, resolveBrandForRequest } from '../config/brands';

const reached = jest.fn();
const app = express();
app.use((req, _res, next) => {
  req.id = 'test';
  next();
});
app.use(brandContext);
app.get('/api/v1/customer/orders', (req, res) => {
  reached(req.brand);
  res.json({ ok: true, brand: req.brand });
});

beforeEach(() => {
  reached.mockClear();
  resetBrandOriginCache();
});
afterAll(() => {
  delete process.env.SODAKKU_ENV_PATH;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('brandContext', () => {
  it('serves requests without an Origin as selorg', async () => {
    const res = await request(app).get('/api/v1/customer/orders');
    expect(res.status).toBe(200);
    expect(res.body.brand).toBe('selorg');
  });

  it('serves selorg and unknown origins as selorg', async () => {
    for (const origin of ['https://dashboard.selorg.com', 'https://unknown.test']) {
      const res = await request(app).get('/api/v1/customer/orders').set('Origin', origin);
      expect(res.status).toBe(200);
      expect(res.body.brand).toBe('selorg');
    }
  });

  it('ignores client-supplied brand headers and query params', async () => {
    const res = await request(app)
      .get('/api/v1/customer/orders?brand=sodakku')
      .set('X-Brand', 'sodakku')
      .set('X-Brand-Key', 'sodakku')
      .set('Origin', 'https://dashboard.selorg.com');
    expect(res.status).toBe(200);
    expect(res.body.brand).toBe('selorg');
  });

  it('refuses a sodakku origin before any route or data access', async () => {
    const res = await request(app).get('/api/v1/customer/orders').set('Origin', 'https://shop.sodakku.test');
    expect(res.status).toBe(503);
    expect(res.body.error.appCode).toBe('BRAND_NOT_ENABLED');
    expect(res.body.data).toBeNull();
    expect(reached).not.toHaveBeenCalled();
  });

  it('matches the origin exactly: look-alike hosts and trailing paths are selorg, case and trailing slash are normalised', async () => {
    for (const origin of ['https://shop.sodakku.test.evil.com', 'http://shop.sodakku.test', 'https://evil-shop.sodakku.test']) {
      const res = await request(app).get('/api/v1/customer/orders').set('Origin', origin);
      expect(res.body.brand).toBe('selorg');
    }
    for (const origin of ['HTTPS://SHOP.SODAKKU.TEST', 'https://shop.sodakku.test/']) {
      const res = await request(app).get('/api/v1/customer/orders').set('Origin', origin);
      expect(res.status).toBe(503);
    }
  });
});

describe('socketBrand', () => {
  it('serves missing, selorg and unknown origins as selorg', () => {
    expect(socketBrand(undefined)).toBe('selorg');
    expect(socketBrand('https://dashboard.selorg.com')).toBe('selorg');
    expect(socketBrand('https://unknown.test')).toBe('selorg');
  });

  it('refuses a sodakku origin or API host', () => {
    expect(socketBrand('https://shop.sodakku.test')).toBeNull();
    expect(socketBrand(undefined, 'api.sodakku.test')).toBeNull();
  });
});

describe('API host attribution (native apps send no Origin)', () => {
  it('refuses requests to a sodakku API host, with or without a port', async () => {
    for (const host of ['api.sodakku.test', 'API.SODAKKU.TEST:443']) {
      const res = await request(app).get('/api/v1/customer/orders').set('Host', host);
      expect(res.status).toBe(503);
      expect(res.body.error.appCode).toBe('BRAND_NOT_ENABLED');
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it('never maps a Selorg host to a partner even if listed in its file', async () => {
    const res = await request(app).get('/api/v1/customer/orders').set('Host', 'api.selorg.com');
    expect(res.status).toBe(200);
    expect(res.body.brand).toBe('selorg');
  });

  it('look-alike hosts are selorg', async () => {
    for (const host of ['api.sodakku.test.evil.com', 'evil-api.sodakku.test']) {
      const res = await request(app).get('/api/v1/customer/orders').set('Host', host);
      expect(res.body.brand).toBe('selorg');
    }
  });

  it('a Selorg host with a sodakku Origin is still refused (partner signal wins)', async () => {
    const res = await request(app).get('/api/v1/customer/orders').set('Host', 'api.selorg.com').set('Origin', 'https://shop.sodakku.test');
    expect(res.status).toBe(503);
  });
});

describe('resolveBrandForRequest', () => {
  it('returns null when Origin and Host name different partners', () => {
    const origins = new Map([['https://a.test', 'sodakku' as const]]);
    const hosts = new Map([['api.b.test', 'other' as never]]);
    expect(resolveBrandForRequest('https://a.test', 'api.b.test', { origins, hosts })).toBeNull();
    expect(resolveBrandForRequest('https://a.test', 'api.unknown.test', { origins, hosts })).toBe('sodakku');
    expect(resolveBrandForRequest(undefined, undefined, { origins, hosts })).toBe('selorg');
  });
});

describe('cache keys', () => {
  it('keep Selorg keys unchanged and namespace other brands', () => {
    expect(cacheKeyPrefix(undefined)).toBe('cache:');
    expect(cacheKeyPrefix('selorg')).toBe('cache:');
    expect(cacheKeyPrefix('sodakku')).toBe('cache:sodakku:');
  });
});
