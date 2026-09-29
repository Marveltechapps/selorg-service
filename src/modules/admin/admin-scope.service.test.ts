/**
 * Login-time scope derivation. The registry is mocked because these assertions are about how a
 * role plus an assignment becomes a scope, not about what happens to be in the database.
 */
import { buildScopeForUser, parseScopeClaim, sameLocationKey, scopeIsUnassigned } from './admin-scope.service';
import type { CanonicalLocation } from '../locations/location-registry.service';

jest.mock('../locations/location-registry.service', () => {
  const rows: CanonicalLocation[] = [
    { id: 'w1', key: 'chennai-hub', code: 'WH-CHE-009', name: 'Chennai Hub', type: 'warehouse', active: true },
    { id: 'w2', key: 'mumbai-hub', code: 'WH-MUM-001', name: 'Mumbai Hub', type: 'warehouse', active: true },
    { id: 'w3', key: 'closed-hub', code: 'WH-OLD-000', name: 'Closed Hub', type: 'warehouse', active: false },
    { id: 's1', key: 'ds-adyar-01', code: 'DS-Adyar-01', name: 'Adyar', type: 'darkstore', active: true },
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

describe('buildScopeForUser', () => {
  it('gives super admin global scope over both location classes', async () => {
    const scope = await buildScopeForUser({ role: 'super_admin' });
    expect(scope.mode).toBe('global');
    expect(scope.types).toEqual(['warehouse', 'darkstore']);
  });

  it('confines a warehouse role to its assigned warehouse', async () => {
    const scope = await buildScopeForUser({ role: 'warehouse', assignedStores: ['chennai-hub'] });
    expect(scope.mode).toBe('location');
    expect(scope.types).toEqual(['warehouse']);
    expect(scope.warehouseKeys).toEqual(['chennai-hub']);
    expect(scope.storeIds).toEqual([]);
    expect(scope.primary).toEqual({ type: 'warehouse', key: 'chennai-hub' });
  });

  it('confines a stall manager to the assigned dark store', async () => {
    const scope = await buildScopeForUser({ role: 'stall_manager', assignedStores: ['DS-Adyar-01'] });
    expect(scope.mode).toBe('location');
    expect(scope.types).toEqual(['darkstore']);
    expect(scope.storeIds).toEqual(['DS-Adyar-01']);
    expect(scopeIsUnassigned(scope)).toBe(false);
  });

  it('confines a darkstore role to its assigned store', async () => {
    const scope = await buildScopeForUser({ role: 'darkstore', assignedStores: ['DS-Adyar-01'] });
    expect(scope.types).toEqual(['darkstore']);
    expect(scope.storeIds).toEqual(['DS-Adyar-01']);
    expect(scope.warehouseKeys).toEqual([]);
  });

  it('keeps multiple assigned warehouses', async () => {
    const scope = await buildScopeForUser({
      role: 'warehouse',
      assignedStores: ['chennai-hub', 'mumbai-hub'],
      primaryStoreId: 'mumbai-hub',
    });
    expect(scope.warehouseKeys).toEqual(['mumbai-hub', 'chennai-hub']);
    expect(scope.primary).toEqual({ type: 'warehouse', key: 'mumbai-hub' });
  });

  it('drops a location the registry reports as inactive', async () => {
    const scope = await buildScopeForUser({ role: 'warehouse', assignedStores: ['chennai-hub', 'closed-hub'] });
    expect(scope.warehouseKeys).toEqual(['chennai-hub']);
  });

  it('will not give a warehouse role a dark store, even if one is assigned', async () => {
    const scope = await buildScopeForUser({ role: 'warehouse', assignedStores: ['DS-Adyar-01'] });
    expect(scope.warehouseKeys).toEqual([]);
    expect(scope.storeIds).toEqual([]);
    expect(scopeIsUnassigned(scope)).toBe(true);
  });

  it('accepts a key the registry does not know, keyed to the role\'s own class', async () => {
    // Operational keys need not exist in the registry; isolation only requires the key come
    // from the identity. An unknown key is still confined to that one key.
    const scope = await buildScopeForUser({ role: 'warehouse', assignedStores: ['kor'] });
    expect(scope.warehouseKeys).toEqual(['kor']);
    expect(scope.primary).toEqual({ type: 'warehouse', key: 'kor' });
  });

  it('flags a location role with no assignment as unassigned', async () => {
    const scope = await buildScopeForUser({ role: 'warehouse', assignedStores: [] });
    expect(scopeIsUnassigned(scope)).toBe(true);
  });

  it('takes hubKey into account as well as assignedStores', async () => {
    const scope = await buildScopeForUser({ role: 'warehouse', hubKey: 'chennai-hub' });
    expect(scope.warehouseKeys).toEqual(['chennai-hub']);
  });

  it('de-duplicates keys that differ only in form', async () => {
    const scope = await buildScopeForUser({
      role: 'warehouse',
      hubKey: 'chennai-hub',
      primaryStoreId: 'CHENNAI-HUB',
      assignedStores: ['chennai-hub'],
    });
    expect(scope.warehouseKeys).toEqual(['chennai-hub']);
  });

  it('treats a non-location role as global with no location types', async () => {
    const scope = await buildScopeForUser({ role: 'finance' });
    expect(scope.mode).toBe('global');
    expect(scope.types).toEqual([]);
    expect(scopeIsUnassigned(scope)).toBe(false);
  });

  it('scopes production to the warehouse class', async () => {
    const scope = await buildScopeForUser({ role: 'production', assignedStores: ['chennai-hub'] });
    expect(scope.types).toEqual(['warehouse']);
    expect(scope.warehouseKeys).toEqual(['chennai-hub']);
  });
});

describe('sameLocationKey', () => {
  it('matches across case and punctuation', () => {
    expect(sameLocationKey('DS-Adyar-01', 'ds adyar 01')).toBe(true);
    expect(sameLocationKey('chennai-hub', 'Chennai-Hub')).toBe(true);
  });

  it('does not match different locations or empty keys', () => {
    expect(sameLocationKey('DS-Adyar-01', 'DS-Anna-02')).toBe(false);
    expect(sameLocationKey('', '')).toBe(false);
  });
});

describe('parseScopeClaim', () => {
  it('rejects a claim that is absent or malformed', () => {
    expect(parseScopeClaim(undefined)).toBeNull();
    expect(parseScopeClaim('global')).toBeNull();
    expect(parseScopeClaim({ mode: 'root' })).toBeNull();
  });

  it('strips values of the wrong shape rather than trusting them', () => {
    const scope = parseScopeClaim({
      mode: 'location',
      types: ['warehouse', 'nonsense'],
      warehouseKeys: ['chennai-hub', 42],
      storeIds: 'not-an-array',
      primary: { type: 'bogus', key: 'x' },
    });
    expect(scope).toEqual({
      mode: 'location',
      types: ['warehouse'],
      warehouseKeys: ['chennai-hub'],
      storeIds: [],
      primary: null,
    });
  });

  it('round-trips a well-formed claim', () => {
    const claim = {
      mode: 'location' as const,
      types: ['darkstore' as const],
      warehouseKeys: [],
      storeIds: ['DS-Adyar-01'],
      primary: { type: 'darkstore' as const, key: 'DS-Adyar-01' },
    };
    expect(parseScopeClaim(claim)).toEqual(claim);
  });
});
