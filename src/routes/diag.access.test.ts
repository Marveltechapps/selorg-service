/**
 * AUD-07: diagnostics mount only when ENABLE_DIAG is set, and always require admin auth.
 *
 * Full `createApp()` cannot load under Jest (uuid ESM). This suite mirrors the exact
 * mount pattern from `app.ts` and asserts the source still matches that pattern.
 */
import fs from 'fs';
import path from 'path';
import express, { type Request, type Response, type NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { rbacGuard } from '../middleware/rbac.middleware';
import { isDiagnosticsEnabled } from '../config/diagnostics';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-at-least-32-characters-long';

/**
 * Stand-in for authenticateAdmin: 401 without Bearer, else next().
 * Real authenticateAdmin is wired the same way in app.ts (before the diag routers).
 */
function requireAdminStub(req: Request, res: Response, next: NextFunction): void {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: { code: 'AUTH_TOKEN_REQUIRED' } });
    return;
  }
  try {
    jwt.verify(auth.slice(7), process.env.JWT_SECRET!);
    next();
  } catch {
    res.status(401).json({ success: false, error: { code: 'AUTH_TOKEN_INVALID' } });
  }
}

function buildDiagApp(enableDiag: boolean) {
  const app = express();
  app.use(express.json());
  app.use(rbacGuard);
  if (enableDiag) {
    const diag = express.Router();
    diag.get('/hubs', (_req, res) => res.json({ success: true, data: [] }));
    diag.get('/order-flow', (_req, res) => res.json({ success: true, data: {} }));
    app.use('/api/v1/diag', requireAdminStub, diag);
  }
  app.use((_req, res) => res.status(404).json({ success: false, message: 'Not found' }));
  return app;
}

function adminToken(): string {
  return jwt.sign(
    {
      id: 'u-super',
      userId: 'u-super',
      email: 'super@selorg.test',
      role: 'super_admin',
      name: 'Super',
      scope: { mode: 'global', types: ['warehouse', 'darkstore'], warehouseKeys: [], storeIds: [], primary: null },
    },
    process.env.JWT_SECRET!,
    { expiresIn: '1h' },
  );
}

describe('AUD-07 diagnostics runtime access', () => {
  it('app.ts still gates diag behind isDiagnosticsEnabled + authenticateAdmin', () => {
    const appSrc = fs.readFileSync(path.join(__dirname, '../app.ts'), 'utf8');
    const diagSrc = fs.readFileSync(path.join(__dirname, '../config/diagnostics.ts'), 'utf8');
    expect(appSrc).toMatch(/isDiagnosticsEnabled\s*\(/);
    expect(appSrc).toMatch(/authenticateAdmin,\s*diagOrderFlowRouter|authenticateAdmin, diagOrderFlowRouter/);
    expect(appSrc).toMatch(/authenticateAdmin,\s*diagHubRouter|authenticateAdmin, diagHubRouter/);
    expect(diagSrc).toMatch(/ENABLE_DIAG/);
    expect(isDiagnosticsEnabled({ ENABLE_DIAG: undefined })).toBe(false);
    expect(isDiagnosticsEnabled({ ENABLE_DIAG: '' })).toBe(false);
    expect(isDiagnosticsEnabled({ ENABLE_DIAG: '1' })).toBe(true);
    expect(isDiagnosticsEnabled({ ENABLE_DIAG: 'true' })).toBe(true);
  });

  it('returns 404 for authenticated admin when ENABLE_DIAG is unset (routers not mounted)', async () => {
    const app = buildDiagApp(false);
    const res = await request(app).get('/api/v1/diag/hubs').set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(404);
  });

  it('returns 401 without admin auth when ENABLE_DIAG is enabled', async () => {
    const app = buildDiagApp(true);
    const res = await request(app).get('/api/v1/diag/hubs');
    expect(res.status).toBe(401);
  });

  it('returns 401 without admin auth on order-flow when ENABLE_DIAG is enabled', async () => {
    const app = buildDiagApp(true);
    const res = await request(app).get('/api/v1/diag/order-flow');
    expect(res.status).toBe(401);
  });

  it('serves diag to an authenticated admin when ENABLE_DIAG is enabled', async () => {
    const app = buildDiagApp(true);
    const res = await request(app).get('/api/v1/diag/hubs').set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
