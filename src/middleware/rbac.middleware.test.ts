import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-at-least-32-characters-long';

/** What the database says about a login, keyed by token userId. Unset = not checkable (as in tests without a DB). */
const mockLiveAccounts = new Map<string, { role: string; active: boolean } | null>();

jest.mock('../modules/admin/rbac.service', () => {
  const rbac = jest.requireActual('../config/rbac');
  const norm = (r: string | null | undefined) => rbac.canonicalRoleKey(r) ?? String(r ?? '').toLowerCase().trim();
  return {
    resolvePermissionsForRole: (role: string, tokenPermissions: string[]) => {
      const key = rbac.canonicalRoleKey(role);
      if (!key) return tokenPermissions;
      return rbac.defaultPermissionsFor(key);
    },
    getLiveAccount: async (userId: string) => (mockLiveAccounts.has(userId) ? mockLiveAccounts.get(userId) : undefined),
    sameRole: (a: string, b: string) => norm(a) === norm(b),
  };
});

// eslint-disable-next-line import/first
import { rbacGuard } from './rbac.middleware';

const GLOBAL_SCOPE = { mode: 'global', types: ['warehouse', 'darkstore'], warehouseKeys: [], storeIds: [], primary: null };
const NO_LOCATION = { mode: 'global', types: [], warehouseKeys: [], storeIds: [], primary: null };
const WAREHOUSE_SCOPE = { mode: 'location', types: ['warehouse'], warehouseKeys: ['chennai-hub'], storeIds: [], primary: { type: 'warehouse', key: 'chennai-hub' } };
const STORE_SCOPE = { mode: 'location', types: ['darkstore'], warehouseKeys: [], storeIds: ['DS-ADYAR-01'], primary: { type: 'darkstore', key: 'DS-ADYAR-01' } };

function token(role: string, scope: object = NO_LOCATION, opts: jwt.SignOptions = { expiresIn: '1h' }): string {
  return jwt.sign({ id: `u-${role}`, userId: `u-${role}`, email: `${role}@selorg.test`, role, name: role, scope }, process.env.JWT_SECRET!, opts);
}

const app = express();
app.use(express.json());
app.use(rbacGuard);
app.all('*', (req, res) => res.json({ ok: true, rbac: req.rbac ?? null }));

type Case = [method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, status: number];

async function expectCases(role: string, scope: object, cases: Case[]): Promise<void> {
  const auth = `Bearer ${token(role, scope)}`;
  for (const [method, path, status] of cases) {
    const res = await request(app)[method](path).set('Authorization', auth).send({});
    if (res.status !== status) throw new Error(`${role} ${method.toUpperCase()} ${path}: expected ${status}, got ${res.status}`);
  }
}

describe('rbacGuard — authentication', () => {
  it('rejects a protected path with no token as 401', async () => {
    const res = await request(app).get('/api/v1/admin/orders');
    expect(res.status).toBe(401);
  });

  it('reports an expired token as 401 AUTH_TOKEN_EXPIRED, not 403', async () => {
    const expired = token('super_admin', GLOBAL_SCOPE, { expiresIn: -10 });
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_TOKEN_EXPIRED');
  });

  it('leaves login and storefront APIs alone', async () => {
    expect((await request(app).post('/api/v1/admin/auth/login').send({})).status).toBe(200);
    expect((await request(app).get('/api/v1/customer/products')).status).toBe(200);
    expect((await request(app).get('/api/v1/rider/legal/terms')).status).toBe(200);
  });

  it('returns a structured 403 naming the module and action', async () => {
    const res = await request(app).get('/api/v1/admin/finance/customer-payments').set('Authorization', `Bearer ${token('admin', GLOBAL_SCOPE)}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
    expect(res.body.error.details).toEqual({ modules: ['payments'], action: 'view' });
  });
});

describe('rbacGuard — live account state', () => {
  afterEach(() => mockLiveAccounts.clear());

  it('ends the session when the account was given another role after sign-in', async () => {
    mockLiveAccounts.set('u-admin', { role: 'finance', active: true });
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${token('admin', GLOBAL_SCOPE)}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_ROLE_CHANGED');
  });

  it('treats role aliases as the same role', async () => {
    mockLiveAccounts.set('u-admin', { role: 'Operations Admin', active: true });
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${token('admin', GLOBAL_SCOPE)}`);
    expect(res.status).toBe(200);
  });

  it('rejects a deleted or deactivated account', async () => {
    mockLiveAccounts.set('u-finance', null);
    const removed = await request(app).get('/api/v1/admin/finance/customer-payments').set('Authorization', `Bearer ${token('finance')}`);
    expect(removed.status).toBe(401);
    expect(removed.body.error.code).toBe('AUTH_ACCOUNT_REMOVED');

    mockLiveAccounts.set('u-finance', { role: 'finance', active: false });
    const inactive = await request(app).get('/api/v1/admin/finance/customer-payments').set('Authorization', `Bearer ${token('finance')}`);
    expect(inactive.status).toBe(401);
    expect(inactive.body.error.code).toBe('AUTH_ACCOUNT_INACTIVE');
  });

  it('a demoted Super Admin token loses access on the next request', async () => {
    mockLiveAccounts.set('u-super_admin', { role: 'admin', active: true });
    const res = await request(app).get('/api/v1/admin/rbac/roles').set('Authorization', `Bearer ${token('super_admin', GLOBAL_SCOPE)}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_ROLE_CHANGED');
  });
});

describe('rbacGuard — legacy routers outside /admin', () => {
  it('the shared bulk/approval API and diagnostics are Super Admin only', async () => {
    await expectCases('super_admin', GLOBAL_SCOPE, [
      ['delete', '/api/v1/shared/bulk-ops/products', 200],
      ['get', '/api/v1/diag/hubs', 200],
    ]);
    for (const role of ['admin', 'warehouse', 'darkstore', 'rider', 'customer_support', 'finance', 'merch', 'stall_manager']) {
      await expectCases(role, GLOBAL_SCOPE, [
        ['delete', '/api/v1/shared/bulk-ops/products', 403],
        ['post', '/api/v1/shared/approvals/batch-approve', 403],
        ['post', '/api/v1/shared/bulk-ops/import/products', 403],
        ['post', '/api/v1/diag/normalize-rider-hub', 403],
      ]);
    }
  });

  it('requires a token on the shared and diagnostics APIs', async () => {
    expect((await request(app).get('/api/v1/shared/search')).status).toBe(401);
    expect((await request(app).get('/api/v1/diag/hubs')).status).toBe(401);
  });

  it('merch, production and logistics follow module grants instead of the `admin` role string', async () => {
    await expectCases('admin', GLOBAL_SCOPE, [
      ['get', '/api/v1/merch/catalog', 403],
      ['get', '/api/v1/production/inventory', 200],
      ['post', '/api/v1/logistics/orders', 200],
      ['get', '/api/v1/logistics/admin/providers', 403],
    ]);
    await expectCases('merch', NO_LOCATION, [
      ['get', '/api/v1/merch/catalog', 200],
      ['get', '/api/v1/production/inventory', 403],
      ['post', '/api/v1/logistics/orders', 403],
    ]);
    await expectCases('customer_support', NO_LOCATION, [['post', '/api/v1/logistics/orders/o1/cancel', 403]]);
    await expectCases('warehouse', WAREHOUSE_SCOPE, [['get', '/api/v1/production/inventory', 200]]);
  });

  it('leaves the logistics webhook and health checks to authenticate themselves', async () => {
    expect((await request(app).post('/api/v1/logistics/webhooks/porter').send({})).status).toBe(200);
    expect((await request(app).get('/api/v1/logistics/health')).status).toBe(200);
  });

  it('the admin status endpoint on the customer orders router is gated like /admin/orders', async () => {
    expect((await request(app).put('/api/v1/customer/orders/o1/update-status').send({})).status).toBe(401);
    await expectCases('admin', GLOBAL_SCOPE, [['put', '/api/v1/customer/orders/o1/update-status', 200]]);
    await expectCases('darkstore', STORE_SCOPE, [['put', '/api/v1/customer/orders/o1/update-status', 200]]);
    for (const role of ['rider', 'customer_support', 'finance', 'merch', 'stall_manager']) {
      await expectCases(role, STORE_SCOPE, [['put', '/api/v1/customer/orders/o1/update-status', 403]]);
    }
  });

  it('every signed-in user can read their own directory profile', async () => {
    await expectCases('finance', NO_LOCATION, [['get', '/api/v1/admin/users/me', 200]]);
    await expectCases('stall_manager', STORE_SCOPE, [['get', '/api/v1/admin/users/me', 200]]);
  });
});

describe('rbacGuard — per role', () => {
  it('Super Admin reaches everything, including unmapped admin paths', async () => {
    await expectCases('super_admin', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/roles', 200],
      ['put', '/api/v1/admin/rbac/roles/finance_admin', 200],
      ['get', '/api/v1/admin/finance/customer-payments', 200],
      ['post', '/api/v1/admin/products', 200],
      ['get', '/api/v1/admin/system/server-status', 200],
      ['get', '/api/v1/admin/some-new-endpoint', 200],
      ['get', '/api/v1/warehouse/transfers', 200],
    ]);
  });

  it('Operations Admin runs operations but not finance, catalog, roles or system', async () => {
    await expectCases('admin', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/orders', 200],
      ['put', '/api/v1/admin/orders/ORD1/update-status', 200],
      ['get', '/api/v1/admin/riders', 200],
      ['get', '/api/v1/rider/dispatch/live-orders', 200],
      ['get', '/api/v1/warehouse/transfers', 200],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
      ['post', '/api/v1/admin/finance/refunds/r1/approve', 403],
      ['post', '/api/v1/admin/products', 403],
      ['get', '/api/v1/admin/roles', 403],
      ['post', '/api/v1/admin/users', 403],
      ['get', '/api/v1/admin/users/u1', 403],
      ['get', '/api/v1/admin/rbac/roles', 403],
      ['get', '/api/v1/admin/platform-config', 403],
      ['get', '/api/v1/admin/some-new-endpoint', 403],
    ]);
  });

  it('Warehouse Manager is confined to warehouse APIs', async () => {
    await expectCases('warehouse', WAREHOUSE_SCOPE, [
      ['get', '/api/v1/warehouse/transfers', 200],
      ['post', '/api/v1/warehouse/darkstore-requests/r1/accept', 200],
      ['post', '/api/v1/warehouse/darkstore-requests/r1/reject', 200],
      ['post', '/api/v1/warehouse/darkstore-requests/r1/pack', 200],
      ['post', '/api/v1/warehouse/darkstore-requests/r1/dispatch', 200],
      ['post', '/api/v1/warehouse/inbound/grns/g1/start', 200],
      ['get', '/api/v1/admin/store-warehouse/warehouse-inventory', 200],
      ['get', '/api/v1/admin/orders', 403],
      ['get', '/api/v1/darkstore/inventory/stock-levels', 403],
      ['get', '/api/v1/admin/customers', 403],
    ]);
  });

  it('Dark Store Manager is confined to dark store and order APIs', async () => {
    await expectCases('darkstore', STORE_SCOPE, [
      ['get', '/api/v1/darkstore/inventory/stock-levels', 200],
      ['get', '/api/v1/admin/orders', 200],
      ['put', '/api/v1/admin/orders/ORD1/update-status', 200],
      ['put', '/api/v1/admin/picker/pickers/p1/approve', 200],
      ['post', '/api/v1/admin/darkstores/DS1/orders/o1/assign', 200],
      ['post', '/api/v1/admin/darkstores/DS1/orders/o1/auto-assign', 200],
      ['post', '/api/v1/admin/orders/o1/reassign-picker', 200],
      ['post', '/api/v1/darkstore/transfer-requests', 200],
      ['post', '/api/v1/darkstore/transfer-requests/t1/receive', 200],
      ['get', '/api/v1/admin/staging-racks', 200],
      ['get', '/api/v1/warehouse/transfers', 403],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
    ]);
  });

  it('Rider Manager runs delivery and riders', async () => {
    await expectCases('rider', NO_LOCATION, [
      ['get', '/api/v1/rider/dispatch/live-orders', 200],
      ['post', '/api/v1/rider/dispatch/assign', 200],
      ['patch', '/api/v1/admin/rider-applications/r1/status', 200],
      ['get', '/api/v1/admin/ops-routes/bd-queue', 200],
      ['post', '/api/v1/admin/bulk-orders/b1/assign-rider', 200],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
      ['get', '/api/v1/admin/customers', 403],
    ]);
  });

  it('Customer Support handles customers and tickets; orders are read-only', async () => {
    await expectCases('customer_support', NO_LOCATION, [
      ['get', '/api/v1/admin/customers', 200],
      ['get', '/api/v1/admin/orders', 200],
      ['get', '/api/v1/admin/support/tickets', 200],
      ['post', '/api/v1/admin/support/tickets/t1/refund', 200],
      ['post', '/api/v1/admin/support/tickets/t1/notes', 200],
      ['get', '/api/v1/admin/finance/refunds/queue', 200],
      ['put', '/api/v1/admin/orders/ORD1/update-status', 403],
      ['post', '/api/v1/admin/orders/ORD1/reassign-picker', 403],
      ['post', '/api/v1/admin/finance/refunds/r1/approve', 403],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
    ]);
  });

  it('Finance Admin owns payments, refunds and payouts', async () => {
    await expectCases('finance', NO_LOCATION, [
      ['get', '/api/v1/admin/finance/customer-payments', 200],
      ['post', '/api/v1/admin/finance/refunds/r1/approve', 200],
      ['get', '/api/v1/admin/picker/earnings', 200],
      ['post', '/api/v1/admin/finance/vendor-payments/payments', 200],
      ['get', '/api/v1/admin/config/earning-rules', 200],
      ['post', '/api/v1/admin/products', 403],
      ['get', '/api/v1/rider/dispatch/live-orders', 403],
    ]);
  });

  it('Catalog Manager owns catalog and content', async () => {
    await expectCases('merch', NO_LOCATION, [
      ['post', '/api/v1/admin/products', 200],
      ['post', '/api/v1/admin/products/bulk-upload', 200],
      ['post', '/api/v1/customer/admin/categories', 200],
      ['post', '/api/v1/admin/mastersheet/process', 200],
      ['get', '/api/v1/admin/ops-routes/stall-ads', 200],
      ['get', '/api/v1/admin/ops-routes/bd-queue', 403],
      ['get', '/api/v1/admin/orders', 403],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
    ]);
  });

  it('Stall Manager only reaches its own stall APIs', async () => {
    await expectCases('stall_manager', STORE_SCOPE, [
      ['get', '/api/v1/stall-manager/me', 200],
      ['post', '/api/v1/stall-manager/records', 200],
      ['get', '/api/v1/admin/orders', 403],
      ['get', '/api/v1/admin/container-stalls', 403],
    ]);
  });

  it('marks authorized requests so legacy role gates defer to the central decision', async () => {
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${token('darkstore', STORE_SCOPE)}`);
    expect(res.body.rbac).toEqual({ authorized: true, modules: ['orders', 'ds-orders'], action: 'view' });
  });
});
