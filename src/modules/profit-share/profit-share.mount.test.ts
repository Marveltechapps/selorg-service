/**
 * The profit share API exists only on the Sodakku deployment.
 * (app.ts cannot be loaded under Jest here, so the same mount function it calls is tested.)
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-at-least-32-characters-long';

import { mountProfitShareRoutes } from './profit-share.routes';

function appFor(brand: 'selorg' | 'sodakku') {
  process.env.APP_BRAND = brand;
  const app = express();
  app.use(express.json());
  const mounted = mountProfitShareRoutes(app);
  app.use((_req, res) => res.status(404).json({ success: false }));
  return { app, mounted };
}

afterAll(() => {
  delete process.env.APP_BRAND;
});

const paths = [
  ['get', '/api/v1/customer/profit-share/summary'],
  ['put', '/api/v1/customer/profit-share/payout-account'],
  ['get', '/api/v1/admin/finance/profit-share/settings'],
  ['post', '/api/v1/admin/finance/profit-share/shares/mark-paid'],
] as const;

describe('profit share routes', () => {
  it('app.ts mounts them through the brand-gated function', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'app.ts'), 'utf8');
    expect(src).toMatch(/mountProfitShareRoutes\(app\);/);
    expect(src).not.toMatch(/profitShare(Customer|Admin)Routes/);
  });

  it.each(paths)('Selorg: %s %s does not exist', async (method, p) => {
    const { app, mounted } = appFor('selorg');
    expect(mounted).toBe(false);
    expect((await request(app)[method](p)).status).toBe(404);
  });

  it.each(paths)('Sodakku: %s %s exists and requires sign-in', async (method, p) => {
    const { app, mounted } = appFor('sodakku');
    expect(mounted).toBe(true);
    expect((await request(app)[method](p)).status).toBe(401);
  });
});
