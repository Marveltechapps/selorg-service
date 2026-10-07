import fs from 'fs';
import path from 'path';
import {
  RBAC_MODULE_IDS,
  ROLE_DEFINITIONS,
  ROLE_KEYS,
  canonicalRoleKey,
  defaultPermissionsFor,
  hasGrant,
  isRbacPermission,
  isSupersededDefault,
  SUPERSEDED_DEFAULTS,
  visibleModules,
} from './rbac';
import { ROUTE_POLICIES } from './rbac-routes';

describe('rbac registry', () => {
  it('defines exactly the nine dashboard roles', () => {
    expect(ROLE_DEFINITIONS.map((d) => d.key)).toEqual([...ROLE_KEYS]);
    expect(ROLE_KEYS).toHaveLength(9);
  });

  it.each([
    ['super_admin', 'super_admin'],
    ['Super Admin', 'super_admin'],
    ['admin', 'operations_admin'],
    ['Operations Admin', 'operations_admin'],
    ['warehouse', 'warehouse_manager'],
    ['darkstore', 'dark_store_manager'],
    ['Dark Store Manager', 'dark_store_manager'],
    ['rider', 'rider_manager'],
    ['support_agent', 'customer_support'],
    ['Customer Support', 'customer_support'],
    ['finance', 'finance_admin'],
    ['merch', 'catalog_manager'],
    ['Catalog Manager', 'catalog_manager'],
    ['stall_manager', 'stall_manager'],
  ])('maps %s to %s', (raw, key) => {
    expect(canonicalRoleKey(raw)).toBe(key);
  });

  it('returns null for unknown roles instead of guessing', () => {
    expect(canonicalRoleKey('picker')).toBeNull();
    expect(canonicalRoleKey('')).toBeNull();
  });

  it('only grants known modules and actions', () => {
    for (const key of ROLE_KEYS) {
      for (const p of defaultPermissionsFor(key)) expect(isRbacPermission(p)).toBe(true);
    }
  });

  it('gives Super Admin everything and nobody else a wildcard', () => {
    expect(defaultPermissionsFor('super_admin')).toEqual(['*']);
    for (const key of ROLE_KEYS.filter((k) => k !== 'super_admin')) {
      expect(defaultPermissionsFor(key)).not.toContain('*');
    }
  });

  it('keeps Operations Admin out of finance, catalog, roles and system', () => {
    const ops = defaultPermissionsFor('operations_admin');
    for (const m of ['payments', 'rider-earn', 'picker-earn', 'earn-rules', 'catalog', 'categories', 'promotions', 'mastersheet', 'users', 'roles', 'settings', 'integrations']) {
      expect(hasGrant(ops, m, 'view')).toBe(false);
    }
    expect(hasGrant(ops, 'orders', 'assign')).toBe(true);
    expect(hasGrant(ops, 'orders', 'refund')).toBe(false);
  });

  it('confines location roles to their location modules', () => {
    const wh = visibleModules(defaultPermissionsFor('warehouse_manager'));
    const ds = visibleModules(defaultPermissionsFor('dark_store_manager'));
    expect(wh).toContain('wh-inv');
    expect(wh).not.toContain('store-inv');
    expect(wh).not.toContain('orders');
    expect(ds).toContain('store-inv');
    expect(ds).toContain('orders');
    expect(ds).not.toContain('wh-inv');
  });

  it('shows a Warehouse Manager only Warehouse Management modules', () => {
    const wh = visibleModules(defaultPermissionsFor('warehouse_manager'));
    for (const m of ['dashboard', 'scanner', 'barcodes', 'notifications', 'rpt-ops']) expect(wh).not.toContain(m);
    expect(wh.every((m) => m === 'vendors' || m === 'wh' || m === 'transfers' || m.startsWith('wh-') || m.startsWith('inbound'))).toBe(true);
  });

  it('recognises only the untouched previous Warehouse Manager defaults for upgrade', () => {
    const legacy = SUPERSEDED_DEFAULTS.warehouse_manager![0]!;
    expect(isSupersededDefault('warehouse_manager', [...legacy].reverse())).toBe(true);
    expect(isSupersededDefault('warehouse_manager', legacy.filter((p) => p !== 'scanner.view'))).toBe(false);
    expect(isSupersededDefault('warehouse_manager', [...legacy, 'orders.view'])).toBe(false);
    expect(isSupersededDefault('warehouse_manager', defaultPermissionsFor('warehouse_manager'))).toBe(false);
    expect(isSupersededDefault('dark_store_manager', legacy)).toBe(false);
    expect(isSupersededDefault('stall_manager', ['stall-my-records.edit', 'stall-home.view', 'stall-my-records.create', 'stall-my-records.view'])).toBe(true);
    expect(hasGrant(defaultPermissionsFor('stall_manager'), 'stall-my-records', 'delete')).toBe(true);
  });

  it('keeps Customer Support read-only on orders', () => {
    const cs = defaultPermissionsFor('customer_support');
    expect(hasGrant(cs, 'orders', 'view')).toBe(true);
    for (const a of ['create', 'edit', 'cancel', 'assign', 'refund'] as const) expect(hasGrant(cs, 'orders', a)).toBe(false);
    expect(hasGrant(cs, 'support', 'refund')).toBe(true);
  });

  it('limits Stall Manager to its own stall pages', () => {
    expect(visibleModules(defaultPermissionsFor('stall_manager'))).toEqual(['stall-home', 'stall-my-records']);
  });

  it('treats manage and any action as implying view', () => {
    expect(hasGrant(['catalog.manage'], 'catalog', 'delete')).toBe(true);
    expect(hasGrant(['catalog.edit'], 'catalog', 'view')).toBe(true);
    expect(hasGrant(['catalog.edit'], 'catalog', 'delete')).toBe(false);
    expect(hasGrant(['catalog.*'], 'categories', 'view')).toBe(false);
  });

  it('only references real modules in the API policy table', () => {
    for (const policy of ROUTE_POLICIES) {
      if (Array.isArray(policy.modules)) for (const m of policy.modules) expect(RBAC_MODULE_IDS.has(m)).toBe(true);
      if (Array.isArray(policy.read)) for (const m of policy.read) expect(RBAC_MODULE_IDS.has(m)).toBe(true);
    }
  });

  // The dashboard's vitest suite runs against a snapshot of these defaults; fail here when they drift.
  const dashboardFixture = path.resolve(__dirname, '../../../selorg-admin-dashboard/src/test/fixtures/rbac-roles.json');
  (fs.existsSync(dashboardFixture) ? it : it.skip)('matches the dashboard test fixture', () => {
    const fixture = JSON.parse(fs.readFileSync(dashboardFixture, 'utf8')) as {
      modules: string[];
      roles: Record<string, { permissions: string[] }>;
    };
    expect(fixture.modules).toEqual([...RBAC_MODULE_IDS]);
    for (const key of ROLE_KEYS) expect(fixture.roles[key]?.permissions).toEqual(defaultPermissionsFor(key));
  });
});
