import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-at-least-32-characters-long';

/** What the database says about a login, keyed by token userId. Unset = not checkable (as in tests without a DB). */
const mockLiveAccounts = new Map<string, { role: string; active: boolean; customRoleId?: string; scopeFp?: string } | null>();
/** Live grants of custom roles, keyed by Role id. */
const mockCustomGrants = new Map<string, string[]>();

jest.mock('../modules/admin/rbac.service', () => {
  const rbac = jest.requireActual('../config/rbac');
  const norm = (r: string | null | undefined) => rbac.canonicalRoleKey(r) ?? String(r ?? '').toLowerCase().trim();
  return {
    resolvePermissionsForRole: (role: string, tokenPermissions: string[], customRoleId?: string | null) => {
      if (customRoleId) return mockCustomGrants.get(customRoleId) ?? [];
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

  it('ends the session when the manager was moved to another location after sign-in', async () => {
    mockLiveAccounts.set('u-darkstore', { role: 'darkstore', active: true, scopeFp: 'store-b-fingerprint' });
    const stale = jwt.sign(
      { id: 'u-darkstore', userId: 'u-darkstore', email: 'ds@selorg.test', role: 'darkstore', name: 'ds', scope: STORE_SCOPE, scopeFp: 'store-a-fingerprint' },
      process.env.JWT_SECRET!,
      { expiresIn: '1h' },
    );
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${stale}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_SCOPE_CHANGED');

    const fresh = jwt.sign(
      { id: 'u-darkstore', userId: 'u-darkstore', email: 'ds@selorg.test', role: 'darkstore', name: 'ds', scope: STORE_SCOPE, scopeFp: 'store-b-fingerprint' },
      process.env.JWT_SECRET!,
      { expiresIn: '1h' },
    );
    expect((await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${fresh}`)).status).toBe(200);
  });

  it('ends the session when the account was given another role after sign-in', async () => {
    mockLiveAccounts.set('u-admin', { role: 'finance', active: true });
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${token('admin', GLOBAL_SCOPE)}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_ROLE_CHANGED');
  });

  it('custom roles use their own live grants and end the session when moved off the role', async () => {
    const customId = '64b0000000000000000000c1';
    mockCustomGrants.set(customId, ['roles.view', 'roles.edit', 'orders.view']);
    const auth = `Bearer ${jwt.sign(
      { id: 'u-custom', userId: 'u-custom', email: 'custom@selorg.test', role: 'admin', customRoleId: customId, name: 'c', scope: GLOBAL_SCOPE },
      process.env.JWT_SECRET!,
      { expiresIn: '1h' },
    )}`;
    mockLiveAccounts.set('u-custom', { role: 'admin', customRoleId: customId, active: true });
    const cases: Array<[method: 'get' | 'post' | 'delete' | 'put', path: string, status: number]> = [
      ['get', '/api/v1/admin/orders', 200],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
      ['get', '/api/v1/admin/rbac/roles', 200],
      ['put', `/api/v1/admin/rbac/roles/${customId}`, 200],
      ['post', `/api/v1/admin/rbac/roles/${customId}/reset`, 200],
      ['post', '/api/v1/admin/rbac/roles', 403],
      ['delete', `/api/v1/admin/rbac/roles/${customId}`, 403],
    ];
    for (const [method, path, status] of cases) {
      const res = await request(app)[method](path).set('Authorization', auth).send({});
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} ${status}`);
    }

    mockLiveAccounts.set('u-custom', { role: 'admin', active: true });
    const moved = await request(app).get('/api/v1/admin/orders').set('Authorization', auth);
    expect(moved.status).toBe(401);
    expect(moved.body.error.code).toBe('AUTH_ROLE_CHANGED');
    mockCustomGrants.clear();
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
      ['post', '/api/v1/admin/goods-receipts', 200],
      ['put', '/api/v1/admin/goods-receipts/GRN-1/lines', 200],
      ['post', '/api/v1/admin/goods-receipts/GRN-1/complete', 200],
      ['post', '/api/v1/admin/goods-receipts/GRN-1/reject', 200],
      ['get', '/api/v1/admin/store-warehouse/warehouse-inventory', 200],
      ['get', '/api/v1/admin/stock-transfers', 200],
      ['post', '/api/v1/admin/stock-transfers', 200],
      ['post', '/api/v1/admin/stock-transfers/WTR-1/approve', 200],
      ['post', '/api/v1/admin/stock-transfers/WTR-1/reject', 200],
      ['post', '/api/v1/admin/stock-transfers/WTR-1/dispatch', 200],
      ['post', '/api/v1/admin/stock-transfers/WTR-1/receive', 200],
      ['post', '/api/v1/admin/stock-transfers/WTR-1/cancel', 200],
      ['post', '/api/v1/admin/warehouse-audits', 200],
      ['put', '/api/v1/admin/warehouse-audits/WAUD-1/counts', 200],
      ['post', '/api/v1/admin/warehouse-audits/WAUD-1/submit', 200],
      ['post', '/api/v1/admin/vendor/vendors', 200],
      ['patch', '/api/v1/admin/vendor/vendors/v1/status', 200],
      ['post', '/api/v1/admin/vendor/vendors/v1/approve', 403],
      ['post', '/api/v1/darkstore/transfer-requests/t1/receive', 403],
      ['get', '/api/v1/admin/store-audits', 403],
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
      ['patch', '/api/v1/darkstore/transfer-requests/t1', 200],
      ['post', '/api/v1/darkstore/transfer-requests/t1/cancel', 200],
      ['get', '/api/v1/admin/staging-racks', 200],
      ['post', '/api/v1/admin/store-audits', 200],
      ['put', '/api/v1/admin/store-audits/AUD-1/counts', 200],
      ['post', '/api/v1/admin/store-audits/AUD-1/cancel', 200],
      ['post', '/api/v1/admin/store-audits/AUD-1/submit', 403],
      ['get', '/api/v1/admin/goods-receipts', 403],
      ['post', '/api/v1/warehouse/darkstore-requests/r1/reject', 403],
      ['get', '/api/v1/warehouse/transfers', 403],
      ['get', '/api/v1/admin/stock-transfers', 403],
      ['post', '/api/v1/admin/stock-transfers/WTR-1/approve', 403],
      ['get', '/api/v1/admin/warehouse-audits', 403],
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
      ['get', '/api/v1/admin/support/tickets', 200],
      ['get', '/api/v1/admin/support/agents', 200],
      ['post', '/api/v1/admin/support/tickets/t1/notes', 200],
      ['post', '/api/v1/admin/support/tickets/t1/assign', 200],
      ['get', '/api/v1/admin/support/faqs', 403],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
      ['get', '/api/v1/admin/customers', 403],
    ]);
  });

  it('worker support queues grant assign only on the queue a role works', () => {
    const rbac = jest.requireActual('../config/rbac');
    const grantsFor = (role: string) => rbac.defaultPermissionsFor(rbac.canonicalRoleKey(role));
    const rider = grantsFor('rider');
    expect(rbac.hasGrant(rider, 'rider-support', 'assign')).toBe(true);
    expect(rbac.hasGrant(rider, 'picker-support', 'view')).toBe(false);
    const cx = grantsFor('customer_support');
    expect(rbac.hasGrant(cx, 'rider-support', 'assign')).toBe(true);
    expect(rbac.hasGrant(cx, 'picker-support', 'assign')).toBe(true);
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
      ['post', '/api/v1/admin/finance/customer-payments/o1/reconcile-cod', 403],
    ]);
  });

  it('Finance Admin owns payments, refunds and payouts', async () => {
    await expectCases('finance', NO_LOCATION, [
      ['get', '/api/v1/admin/finance/customer-payments', 200],
      ['post', '/api/v1/admin/finance/refunds/r1/approve', 200],
      ['post', '/api/v1/admin/finance/customer-payments/o1/reconcile-cod', 200],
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
      ['post', '/api/v1/admin/mastersheet/finalize', 200],
      ['get', '/api/v1/admin/mastersheet/history/abc/failed-rows', 200],
      ['get', '/api/v1/admin/ops-routes/stall-ads', 200],
      ['get', '/api/v1/admin/ops-routes/bd-queue', 403],
      ['get', '/api/v1/admin/orders', 403],
      ['get', '/api/v1/admin/finance/customer-payments', 403],
    ]);
  });

  it('stall network routes follow the areas / stalls / stall-staff grants', async () => {
    await expectCases('merch', NO_LOCATION, [
      ['get', '/api/v1/admin/stall-network/areas', 200],
      ['post', '/api/v1/admin/stall-network/areas', 200],
      ['delete', '/api/v1/admin/stall-network/areas/abc', 403],
      ['post', '/api/v1/admin/stall-network/stalls', 200],
      ['post', '/api/v1/admin/stall-network/stalls/abc/deactivate', 200],
      ['get', '/api/v1/admin/stall-network/employees', 403],
      ['post', '/api/v1/admin/stall-network/employees/abc/assign', 403],
    ]);
    await expectCases('finance', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/stall-network/employees', 200],
      ['patch', '/api/v1/admin/stall-network/employees/abc', 200],
      ['post', '/api/v1/admin/stall-network/employees/abc/assign', 200],
      ['post', '/api/v1/admin/stall-network/employees', 403],
      ['get', '/api/v1/admin/stall-network/stalls/options', 200],
      ['post', '/api/v1/admin/stall-network/stalls', 403],
      ['post', '/api/v1/admin/stall-network/stalls/abc/status', 403],
    ]);
  });

  it('stall samples and incentive rules follow their own module grants', async () => {
    await expectCases('merch', NO_LOCATION, [
      ['get', '/api/v1/admin/stall-network/samples/product-options', 200],
      ['post', '/api/v1/admin/stall-network/samples', 200],
      ['post', '/api/v1/admin/stall-network/samples/abc/distributions', 200],
      ['post', '/api/v1/admin/stall-network/samples/abc/reconcile', 200],
      ['get', '/api/v1/admin/stall-network/incentive-rules', 403],
    ]);
    await expectCases('finance', GLOBAL_SCOPE, [
      ['post', '/api/v1/admin/stall-network/incentive-rules', 200],
      ['patch', '/api/v1/admin/stall-network/incentive-rules/abc', 200],
      ['post', '/api/v1/admin/stall-network/incentive-rules/abc/activate', 200],
      ['post', '/api/v1/admin/stall-network/incentive-rules/abc/expire', 200],
      ['delete', '/api/v1/admin/stall-network/incentive-rules/abc', 403],
      ['post', '/api/v1/admin/stall-network/samples', 403],
    ]);
  });

  it('stall earnings follow the stall-earnings grants', async () => {
    await expectCases('finance', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/stall-network/earnings', 200],
      ['get', '/api/v1/admin/stall-network/earnings/export', 200],
      ['post', '/api/v1/admin/stall-network/earnings/calculate', 200],
      ['patch', '/api/v1/admin/stall-network/earnings/abc', 200],
      ['post', '/api/v1/admin/stall-network/earnings/abc/approve', 200],
      ['post', '/api/v1/admin/stall-network/earnings/abc/hold', 200],
      ['post', '/api/v1/admin/stall-network/earnings/abc/pay', 200],
    ]);
    await expectCases('merch', NO_LOCATION, [
      ['get', '/api/v1/admin/stall-network/earnings', 403],
      ['post', '/api/v1/admin/stall-network/earnings/abc/approve', 403],
    ]);
  });

  it('stall ads and conversions follow their own module grants', async () => {
    await expectCases('merch', NO_LOCATION, [
      ['post', '/api/v1/admin/stall-network/ads', 200],
      ['patch', '/api/v1/admin/stall-network/ads/abc', 200],
      ['post', '/api/v1/admin/stall-network/ads/abc/publish', 200],
      ['post', '/api/v1/admin/stall-network/ads/abc/end', 200],
      ['delete', '/api/v1/admin/stall-network/ads/abc', 403],
      ['post', '/api/v1/admin/stall-network/conversions', 403],
    ]);
    await expectCases('finance', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/stall-network/ads', 403],
      ['get', '/api/v1/admin/stall-network/conversions', 403],
    ]);
  });

  it('Stall Manager only reaches its own stall APIs', async () => {
    await expectCases('stall_manager', STORE_SCOPE, [
      ['get', '/api/v1/stall-manager/me', 200],
      ['post', '/api/v1/stall-manager/records', 200],
      ['delete', '/api/v1/stall-manager/records/abc', 200],
      ['delete', '/api/v1/admin/container-stalls/records/abc', 403],
      ['get', '/api/v1/admin/orders', 403],
      ['get', '/api/v1/admin/container-stalls', 403],
      ['get', '/api/v1/admin/stall-network/areas', 403],
      ['get', '/api/v1/admin/stall-network/stalls', 403],
      ['get', '/api/v1/admin/stall-network/employees', 403],
      ['get', '/api/v1/admin/stall-network/records', 403],
      ['get', '/api/v1/admin/stall-network/earnings', 403],
      ['post', '/api/v1/admin/stall-network/earnings/calculate', 403],
      ['get', '/api/v1/admin/container-stalls/managers', 403],
      ['put', '/api/v1/admin/container-stalls/managers/m1/stalls', 403],
      ['get', '/api/v1/admin/container-stalls/records', 403],
    ]);
  });

  it('worker onboarding decisions need the approvals module, not just directory access', async () => {
    await expectCases('rider_manager', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/rider-applications', 200],
      ['post', '/api/v1/admin/rider-applications/r1/approve', 200],
      ['post', '/api/v1/admin/rider-applications/r1/reject', 200],
      ['post', '/api/v1/admin/rider-applications/r1/request-info', 200],
      ['patch', '/api/v1/admin/rider-applications/r1/status', 200],
      ['put', '/api/v1/admin/pickers/p1/approve', 403],
    ]);
    await expectCases('dark_store_manager', STORE_SCOPE, [
      ['get', '/api/v1/admin/rider-applications', 200],
      ['post', '/api/v1/admin/rider-applications/r1/approve', 403],
      ['post', '/api/v1/admin/rider-applications/r1/reject', 403],
      ['patch', '/api/v1/admin/rider-applications/r1/status', 403],
      ['put', '/api/v1/admin/pickers/p1/approve', 200],
      ['put', '/api/v1/admin/pickers/p1/reject', 200],
      ['post', '/api/v1/admin/pickers/p1/request-info', 200],
    ]);
  });

  it('earning rule approval needs earn-rules.approve; view-only roles cannot change rules', async () => {
    await expectCases('finance', GLOBAL_SCOPE, [
      ['post', '/api/v1/admin/config/earning-rules', 200],
      ['put', '/api/v1/admin/config/earning-rules/r1', 200],
      ['post', '/api/v1/admin/config/earning-rules/r1/approve', 200],
      ['post', '/api/v1/admin/config/earning-rules/r1/expire', 200],
      ['delete', '/api/v1/admin/config/earning-rules/r1', 200],
    ]);
    await expectCases('rider_manager', GLOBAL_SCOPE, [
      ['get', '/api/v1/admin/config/earning-rules', 200],
      ['post', '/api/v1/admin/config/earning-rules', 403],
      ['put', '/api/v1/admin/config/earning-rules/r1', 403],
      ['post', '/api/v1/admin/config/earning-rules/r1/approve', 403],
      ['post', '/api/v1/admin/config/earning-rules/r1/submit', 403],
      ['delete', '/api/v1/admin/config/earning-rules/r1', 403],
    ]);
  });

  it('shift template activation needs shifts.publish; delete needs shifts.delete', async () => {
    await expectCases('rider_manager', GLOBAL_SCOPE, [
      ['post', '/api/v1/admin/config/shift-templates', 200],
      ['put', '/api/v1/admin/config/shift-templates/t1', 200],
      ['post', '/api/v1/admin/config/shift-templates/t1/activate', 200],
      ['post', '/api/v1/admin/config/shift-templates/t1/duplicate', 200],
      ['get', '/api/v1/admin/config/shift-templates/t1/impact', 200],
      ['delete', '/api/v1/admin/config/shift-templates/t1', 403],
    ]);
    await expectCases('dark_store_manager', STORE_SCOPE, [
      ['get', '/api/v1/admin/config/shift-templates', 200],
      ['post', '/api/v1/admin/config/shift-templates/t1/activate', 403],
      ['post', '/api/v1/admin/config/shift-templates', 403],
    ]);
  });

  it('roster assign, swap, remove and remind need roster.assign', async () => {
    await expectCases('dark_store_manager', STORE_SCOPE, [
      ['get', '/api/v1/admin/picker/roster', 200],
      ['post', '/api/v1/admin/picker/roster/assign', 200],
      ['post', '/api/v1/admin/picker/roster/swap', 200],
      ['post', '/api/v1/admin/picker/roster/remove', 200],
      ['post', '/api/v1/admin/picker/roster/remind', 200],
    ]);
    await expectCases('finance', GLOBAL_SCOPE, [
      ['post', '/api/v1/admin/picker/roster/assign', 403],
      ['post', '/api/v1/admin/picker/roster/swap', 403],
      ['post', '/api/v1/admin/picker/roster/remove', 403],
    ]);
  });

  it('exception centre: acknowledge/resolve/escalate need edit, assign needs assign', async () => {
    const base = '/api/v1/admin/analytics/live-exceptions';
    await expectCases('dark_store_manager', STORE_SCOPE, [
      ['get', base, 200],
      ['get', `${base}/owners`, 200],
      ['post', `${base}/ord:abc:sla/acknowledge`, 200],
      ['post', `${base}/ord:abc:sla/resolve`, 200],
      ['post', `${base}/ord:abc:sla/escalate`, 200],
      ['post', `${base}/ord:abc:sla/assign`, 403],
    ]);
    await expectCases('finance', GLOBAL_SCOPE, [
      ['post', `${base}/ord:abc:sla/acknowledge`, 403],
      ['post', `${base}/ord:abc:sla/resolve`, 403],
    ]);
  });

  it('marks authorized requests so legacy role gates defer to the central decision', async () => {
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${token('darkstore', STORE_SCOPE)}`);
    expect(res.body.rbac).toEqual({ authorized: true, modules: ['orders', 'ds-orders'], action: 'view' });
  });

  it('global search is open to every signed-in role; each result type checks its own grant', async () => {
    for (const role of ['super_admin', 'finance', 'merch', 'stall_manager']) {
      await expectCases(role, GLOBAL_SCOPE, [['get', '/api/v1/admin/search?q=ab', 200]]);
    }
  });
});

describe('rbacGuard — custom roles with explicit grants', () => {
  async function asCustom(permissions: string[], cases: Case[]): Promise<void> {
    const auth = `Bearer ${jwt.sign(
      { id: 'u-custom', userId: 'u-custom', email: 'custom@selorg.test', role: 'qa_custom_role', name: 'Custom', scope: GLOBAL_SCOPE, permissions },
      process.env.JWT_SECRET!,
      { expiresIn: '1h' },
    )}`;
    for (const [method, path, status] of cases) {
      const res = await request(app)[method](path).set('Authorization', auth).send({});
      if (res.status !== status) throw new Error(`custom ${method.toUpperCase()} ${path}: expected ${status}, got ${res.status}`);
    }
  }

  it('view-only Catalog can list but every write is refused', async () => {
    await asCustom(['catalog.view'], [
      ['get', '/api/v1/admin/products', 200],
      ['post', '/api/v1/admin/products', 403],
      ['put', '/api/v1/admin/products/p1', 403],
      ['delete', '/api/v1/admin/products/p1', 403],
      ['post', '/api/v1/admin/products/bulk-upload', 403],
    ]);
  });

  it('Workforce view without approve cannot decide or review applications', async () => {
    await asCustom(['rider-approvals.view', 'picker-approvals.view'], [
      ['get', '/api/v1/admin/rider-applications', 200],
      ['post', '/api/v1/admin/rider-applications/r1/approve', 403],
      ['post', '/api/v1/admin/rider-applications/r1/reject', 403],
      ['post', '/api/v1/admin/rider-applications/r1/request-info', 403],
      ['put', '/api/v1/admin/pickers/p1/approve', 403],
      ['put', '/api/v1/admin/pickers/p1/reject', 403],
    ]);
  });

  it('customer, rider and payout-run writes follow their own grants', async () => {
    await asCustom(['customers.view', 'rider-dir.view', 'picker-dir.view', 'rider-earn.view'], [
      ['get', '/api/v1/admin/customers/c1/notes', 200],
      ['get', '/api/v1/admin/customers/c1/wallet/transactions', 200],
      ['patch', '/api/v1/admin/customers/c1', 403],
      ['post', '/api/v1/admin/customers/c1/notes', 403],
      ['post', '/api/v1/admin/customers/c1/wallet/credit', 403],
      ['patch', '/api/v1/admin/riders/r1/status', 403],
      ['patch', '/api/v1/admin/riders/r1/profile', 403],
      ['post', '/api/v1/admin/riders/r1/earnings/adjust', 403],
      ['patch', '/api/v1/admin/picker/pickers/p1/status', 403],
      ['get', '/api/v1/admin/workforce/payout-runs', 200],
      ['post', '/api/v1/admin/workforce/payout-runs', 403],
      ['post', '/api/v1/admin/workforce/payout-runs/x1/approve', 403],
    ]);
    await asCustom(['customers.view', 'customers.edit', 'customers.create', 'rider-dir.edit', 'picker-dir.edit', 'rider-earn.edit', 'rider-earn.create', 'rider-earn.approve'], [
      ['patch', '/api/v1/admin/customers/c1', 200],
      ['post', '/api/v1/admin/customers/c1/notes', 200],
      ['post', '/api/v1/admin/customers/c1/wallet/credit', 200],
      ['patch', '/api/v1/admin/riders/r1/profile', 200],
      ['post', '/api/v1/admin/riders/r1/earnings/adjust', 200],
      ['patch', '/api/v1/admin/picker/pickers/p1/status', 200],
      ['post', '/api/v1/admin/workforce/payout-runs', 200],
      ['post', '/api/v1/admin/workforce/payout-runs/x1/approve', 200],
    ]);
  });

  it('rider directory edit alone cannot adjust earnings', async () => {
    await asCustom(['rider-dir.view', 'rider-dir.edit'], [
      ['patch', '/api/v1/admin/riders/r1/profile', 200],
      ['post', '/api/v1/admin/riders/r1/earnings/adjust', 403],
    ]);
  });
});

describe('rbacGuard — network-wide data for location-scoped callers', () => {
  const RESTRICTED_OPS = { mode: 'location', types: ['warehouse', 'darkstore'], warehouseKeys: ['chennai-hub'], storeIds: ['DS-ADYAR-01'], primary: { type: 'darkstore', key: 'DS-ADYAR-01' } };
  const paths = [
    '/api/v1/admin/customers',
    '/api/v1/admin/support/tickets',
    '/api/v1/admin/bulk-orders',
    '/api/v1/admin/workforce/payroll/picker',
  ];

  it('lets an unrestricted Operations Admin read data that has no location link', async () => {
    const auth = `Bearer ${token('admin', GLOBAL_SCOPE)}`;
    for (const p of ['/api/v1/admin/customers', '/api/v1/admin/support/tickets', '/api/v1/admin/bulk-orders']) {
      expect((await request(app).get(p).set('Authorization', auth)).status).toBe(200);
    }
  });

  it('refuses the same paths to an Operations Admin restricted to a store group', async () => {
    const auth = `Bearer ${token('admin', RESTRICTED_OPS)}`;
    for (const p of paths) {
      const res = await request(app).get(p).set('Authorization', auth);
      expect([p, res.status]).toEqual([p, 403]);
      // Either the module is not granted at all, or it is but the data is network-wide.
      expect(['SCOPE_VIOLATION', 'PERMISSION_DENIED']).toContain(res.body.error.code);
    }
    expect((await request(app).get('/api/v1/admin/customers').set('Authorization', auth)).body.error.code).toBe('SCOPE_VIOLATION');
  });

  it('still lets the restricted Operations Admin reach location-scoped orders', async () => {
    const res = await request(app).get('/api/v1/admin/orders').set('Authorization', `Bearer ${token('admin', RESTRICTED_OPS)}`);
    expect(res.status).toBe(200);
  });
});
