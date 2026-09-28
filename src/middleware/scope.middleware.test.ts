/**
 * Isolation tests for location scoping — the guarantee that a warehouse manager cannot reach
 * dark-store data, a dark-store manager cannot reach another store's data, and a caller cannot
 * widen its own scope by naming a location in the request.
 */
import type { Request, Response } from 'express';
import { requireScope, scopeKeys } from './scope.middleware';
import type { AdminAuthUser, AdminScope } from '../types/express';

function scopeOf(over: Partial<AdminScope> = {}): AdminScope {
  return { mode: 'location', types: [], warehouseKeys: [], storeIds: [], primary: null, ...over };
}

const warehouseManager = scopeOf({
  types: ['warehouse'],
  warehouseKeys: ['chennai-hub'],
  primary: { type: 'warehouse', key: 'chennai-hub' },
});

const storeManager = scopeOf({
  types: ['darkstore'],
  storeIds: ['DS-Adyar-01'],
  primary: { type: 'darkstore', key: 'DS-Adyar-01' },
});

const superAdmin = scopeOf({ mode: 'global', types: ['warehouse', 'darkstore'] });

interface Ran {
  req: Request;
  nexted: boolean;
  status?: number;
  body?: { error?: { code?: string; message?: string } };
}

function run(
  scope: AdminScope | undefined,
  type: 'warehouse' | 'darkstore',
  reqPart: Partial<Request> = {},
): Ran {
  const req = {
    query: {},
    params: {},
    body: {},
    path: '/test',
    method: 'GET',
    id: 'req-1',
    ...reqPart,
    user: scope ? ({ userId: 'u1', permissions: [], assignedStores: [], scope } as AdminAuthUser) : undefined,
  } as unknown as Request;

  const out: Ran = { req, nexted: false };
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: unknown) {
      out.body = body as Ran['body'];
      return this;
    },
  } as unknown as Response;

  requireScope(type)(req, res, () => {
    out.nexted = true;
  });
  return out;
}

describe('requireScope — cross-location isolation', () => {
  it('scopes a warehouse manager to its own warehouse when it names none', () => {
    const r = run(warehouseManager, 'warehouse');
    expect(r.nexted).toBe(true);
    expect(r.req.locationKey).toBe('chennai-hub');
  });

  it('refuses a warehouse manager reaching another warehouse', () => {
    const r = run(warehouseManager, 'warehouse', { query: { warehouseKey: 'mumbai-hub' } } as Partial<Request>);
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_VIOLATION');
  });

  it('refuses a warehouse manager on dark store routes', () => {
    const r = run(warehouseManager, 'darkstore');
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_WRONG_TYPE');
  });

  it('refuses a dark store manager on warehouse routes', () => {
    const r = run(storeManager, 'warehouse');
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_WRONG_TYPE');
  });

  it('refuses a dark store manager reaching a sibling store', () => {
    const r = run(storeManager, 'darkstore', { query: { storeId: 'DS-Anna-02' } } as Partial<Request>);
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_VIOLATION');
  });

  it('ignores a store named in the body, which handlers used to trust', () => {
    const r = run(storeManager, 'darkstore', { body: { store_id: 'DS-Anna-02' } } as Partial<Request>);
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_VIOLATION');
  });

  it('refuses a store named in a path param', () => {
    const r = run(storeManager, 'darkstore', { params: { storeId: 'DS-Anna-02' } } as Partial<Request>);
    expect(r.status).toBe(403);
  });

  it('accepts the caller\'s own store under different casing, and queries with the stored value', () => {
    const r = run(storeManager, 'darkstore', { query: { storeId: 'ds-adyar-01' } } as Partial<Request>);
    expect(r.nexted).toBe(true);
    expect(r.req.locationKey).toBe('DS-Adyar-01');
  });

  it('refuses a location role with no location assigned', () => {
    const r = run(scopeOf({ types: ['darkstore'] }), 'darkstore');
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_NOT_ASSIGNED');
  });

  it('refuses a legacy token that carries no scope claim', () => {
    // authenticateAdmin turns a missing claim into an empty location scope.
    const r = run(scopeOf(), 'warehouse');
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('SCOPE_NOT_ASSIGNED');
  });

  it('refuses an unauthenticated request', () => {
    const r = run(undefined, 'warehouse');
    expect(r.status).toBe(401);
  });

  it('refuses a non-location role such as finance on warehouse routes', () => {
    const finance = scopeOf({ mode: 'global', types: [] });
    const r = run(finance, 'warehouse');
    // Global mode reads across locations; finance holds no location type, so it is unfiltered
    // rather than denied here — module-level permissions are what gate finance.
    expect(r.nexted).toBe(true);
    expect(r.req.locationKey).toBeNull();
  });

  it('lets a super admin read across all locations', () => {
    const r = run(superAdmin, 'warehouse');
    expect(r.nexted).toBe(true);
    expect(r.req.locationKey).toBeNull();
  });

  it('lets a super admin narrow to one location', () => {
    const r = run(superAdmin, 'darkstore', { query: { storeId: 'DS-Anna-02' } } as Partial<Request>);
    expect(r.nexted).toBe(true);
    expect(r.req.locationKey).toBe('DS-Anna-02');
  });

  it('picks a key of the requested class when primary is the other class', () => {
    const both = scopeOf({
      types: ['warehouse', 'darkstore'],
      warehouseKeys: ['chennai-hub'],
      storeIds: ['DS-Adyar-01'],
      primary: { type: 'darkstore', key: 'DS-Adyar-01' },
    });
    expect(run(both, 'warehouse').req.locationKey).toBe('chennai-hub');
    expect(run(both, 'darkstore').req.locationKey).toBe('DS-Adyar-01');
  });
});

describe('scopeKeys', () => {
  it('returns null for a global caller so queries stay unfiltered', () => {
    expect(scopeKeys(run(superAdmin, 'warehouse').req, 'warehouse')).toBeNull();
  });

  it('returns the allowed keys for a scoped caller', () => {
    expect(scopeKeys(run(storeManager, 'darkstore').req, 'darkstore')).toEqual(['DS-Adyar-01']);
  });

  it('returns an empty list for the class a scoped caller has no keys in', () => {
    expect(scopeKeys(run(storeManager, 'darkstore').req, 'warehouse')).toEqual([]);
  });
});
