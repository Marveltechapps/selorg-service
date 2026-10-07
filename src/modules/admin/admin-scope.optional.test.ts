/**
 * Opt-in location scope for Operations Admin and Rider Manager, and the scope fingerprint that
 * ends a session when the assignment changes. Registry mocked as in admin-scope.service.test.
 */
import { buildScopeForUser, isOptionallyScopedRole, scopeFingerprint, scopeIsUnassigned } from './admin-scope.service';
import type { CanonicalLocation } from '../locations/location-registry.service';

jest.mock('../locations/location-registry.service', () => {
  const rows: CanonicalLocation[] = [
    { id: 'w1', key: 'chennai-hub', code: 'WH-CHE-009', name: 'Chennai Hub', type: 'warehouse', active: true },
    { id: 's1', key: 'ds-adyar-01', code: 'DS-Adyar-01', name: 'Adyar', type: 'darkstore', active: true },
    { id: 's2', key: 'ds-besant-01', code: 'DS-Besant-01', name: 'Besant', type: 'darkstore', active: true },
    { id: 's9', key: 'ds-closed-09', code: 'DS-Closed-09', name: 'Closed', type: 'darkstore', active: false },
  ];
  const toScopeKey = (raw?: string | null) =>
    String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return {
    toScopeKey,
    resolveLocation: async (ref: string) => {
      const key = toScopeKey(ref);
      return rows.find((r) => r.id === ref || r.code.toUpperCase() === String(ref).toUpperCase() || r.key === key) ?? null;
    },
  };
});

describe('Operations Admin scope (opt-in)', () => {
  it('stays network-wide when not restricted, even with stores on record', async () => {
    const scope = await buildScopeForUser({ role: 'admin', assignedStores: ['DS-Adyar-01', 'DS-Besant-01'] });
    expect(scope.mode).toBe('global');
    expect(scope.types).toEqual(['warehouse', 'darkstore']);
  });

  it('is confined to its store group when restricted', async () => {
    const scope = await buildScopeForUser({ role: 'operations_admin', assignedStores: ['DS-Adyar-01', 'chennai-hub'], restrictToAssignment: true });
    expect(scope.mode).toBe('location');
    expect(scope.storeIds).toEqual(['DS-Adyar-01']);
    expect(scope.warehouseKeys).toEqual(['chennai-hub']);
    expect(scope.storeIds).not.toContain('DS-Besant-01');
  });

  it('refuses sign-in when the restriction resolves to no active location', async () => {
    const scope = await buildScopeForUser({ role: 'admin', assignedStores: ['DS-Closed-09'], restrictToAssignment: true });
    expect(scopeIsUnassigned(scope)).toBe(true);
  });
});

describe('Rider Manager scope (opt-in)', () => {
  it('keeps the previous behaviour when not restricted: no location types', async () => {
    const scope = await buildScopeForUser({ role: 'rider', assignedStores: ['DS-Adyar-01'] });
    expect(scope).toMatchObject({ mode: 'global', types: [] });
  });

  it('is confined to its hubs (dark stores) when restricted, never warehouses', async () => {
    const scope = await buildScopeForUser({ role: 'rider_manager', assignedStores: ['DS-Adyar-01', 'chennai-hub'], restrictToAssignment: true });
    expect(scope.mode).toBe('location');
    expect(scope.types).toEqual(['darkstore']);
    expect(scope.storeIds).toEqual(['DS-Adyar-01']);
    expect(scope.warehouseKeys).toEqual([]);
  });
});

describe('restriction flag is ignored for other roles', () => {
  it('super admin stays global', async () => {
    const scope = await buildScopeForUser({ role: 'super_admin', assignedStores: ['DS-Adyar-01'], restrictToAssignment: true });
    expect(scope.mode).toBe('global');
  });
  it('only Operations Admin and Rider Manager are optionally scoped', () => {
    expect(isOptionallyScopedRole('admin')).toBe(true);
    expect(isOptionallyScopedRole('rider')).toBe(true);
    expect(isOptionallyScopedRole('darkstore')).toBe(false);
    expect(isOptionallyScopedRole('finance')).toBe(false);
  });
});

describe('scopeFingerprint', () => {
  it('ignores order, case and duplicates', () => {
    expect(scopeFingerprint({ assignedStores: ['DS-Adyar-01', 'chennai-hub'], primaryStoreId: 'DS-Adyar-01' }))
      .toBe(scopeFingerprint({ assignedStores: ['Chennai-Hub', 'ds-adyar-01'] }));
  });
  it('changes when the manager moves to another store', () => {
    expect(scopeFingerprint({ assignedStores: ['DS-Adyar-01'] })).not.toBe(scopeFingerprint({ assignedStores: ['DS-Besant-01'] }));
  });
  it('changes when the restriction is switched on', () => {
    expect(scopeFingerprint({ assignedStores: ['DS-Adyar-01'] })).not.toBe(scopeFingerprint({ assignedStores: ['DS-Adyar-01'], restrictToAssignment: true }));
  });
});
