import mongoose, { Schema, type PipelineStage } from 'mongoose';
import sift from 'sift';
import {
  applyTenantToQuery,
  guardUpdate,
  isTenantScopingEnabled,
  scopeFilter,
  scopePipeline,
  stampInsertDocs,
  tenantFilter,
  tenantSaveError,
  tenantScopePlugin,
  type SavableDoc,
} from './tenantScope';
import { currentTenant, runWithTenant } from './tenantContext';

const schema = new Schema({ customerId: String, status: String, total: Number });
tenantScopePlugin(schema);
const Order = mongoose.model('TenantScopeTestOrder', schema);

const rows = [
  { _id: 'legacy-1', customerId: 'c1', status: 'placed' }, // pre-tenancy Selorg row: no field
  { _id: 'selorg-1', customerId: 'c1', status: 'placed', tenant: 'selorg' },
  { _id: 'sodakku-1', customerId: 'c1', status: 'placed', tenant: 'sodakku' },
];
const visible = (filter: Record<string, unknown>) => rows.filter(sift(filter as never)).map((r) => r._id);

function fakeDoc(init: { isNew: boolean; tenant?: string; modified?: boolean; sub?: boolean }): SavableDoc & { tenant?: string } {
  const doc: SavableDoc & { tenant?: string } = {
    isNew: init.isNew,
    $isSubdocument: init.sub,
    tenant: init.tenant,
    get: (p: string) => (p === 'tenant' ? doc.tenant : undefined),
    set: (p: string, v: unknown) => {
      if (p === 'tenant') doc.tenant = v as string;
    },
    isModified: () => Boolean(init.modified),
  };
  return doc;
}

describe('tenant scoping switch', () => {
  it('is off unless TENANT_SCOPING_ENABLED is exactly true', () => {
    expect(isTenantScopingEnabled({})).toBe(false);
    expect(isTenantScopingEnabled({ TENANT_SCOPING_ENABLED: '' })).toBe(false);
    expect(isTenantScopingEnabled({ TENANT_SCOPING_ENABLED: '1' })).toBe(false);
    expect(isTenantScopingEnabled({ TENANT_SCOPING_ENABLED: 'TRUE' })).toBe(true);
  });

  it('defaults to the Selorg tenant outside a request', () => {
    expect(currentTenant()).toBe('selorg');
    expect(runWithTenant('sodakku', () => currentTenant())).toBe('sodakku');
  });
});

describe('row filter', () => {
  it('Selorg sees legacy rows and its own rows, never Sodakku rows', () => {
    expect(visible(tenantFilter('selorg'))).toEqual(['legacy-1', 'selorg-1']);
  });

  it('Sodakku sees only its own rows, never legacy Selorg rows', () => {
    expect(visible(tenantFilter('sodakku'))).toEqual(['sodakku-1']);
  });

  it('a caller filter naming tenant cannot widen the scope', () => {
    expect(visible(scopeFilter({ tenant: 'selorg' }, 'sodakku'))).toEqual([]);
    expect(visible(scopeFilter({ $or: [{ tenant: 'sodakku' }, { tenant: { $exists: false } }] }, 'sodakku'))).toEqual(['sodakku-1']);
    expect(visible(scopeFilter({ tenant: 'sodakku' }, 'selorg'))).toEqual([]);
  });

  it('a guessed id from the other tenant is not found (IDOR)', () => {
    expect(visible(scopeFilter({ _id: 'selorg-1' }, 'sodakku'))).toEqual([]);
    expect(visible(scopeFilter({ _id: 'legacy-1' }, 'sodakku'))).toEqual([]);
    expect(visible(scopeFilter({ _id: 'sodakku-1' }, 'selorg'))).toEqual([]);
    expect(visible(scopeFilter({ _id: 'sodakku-1' }, 'sodakku'))).toEqual(['sodakku-1']);
  });
});

describe('query middleware', () => {
  it('scopes reads, counts, deletes and distinct', () => {
    const queries = [
      Order.find({ customerId: 'c1' }),
      Order.findOne({ _id: 'selorg-1' }),
      Order.findById('selorg-1'),
      Order.countDocuments({ status: 'placed' }),
      Order.deleteMany({ customerId: 'c1' }),
      Order.deleteOne({ _id: 'selorg-1' }),
      Order.findOneAndDelete({ _id: 'selorg-1' }),
      Order.distinct('status', { customerId: 'c1' }),
    ];
    for (const q of queries) {
      applyTenantToQuery(q as never, 'sodakku');
      expect(visible(q.getFilter())).toEqual(rows.filter(sift(q.getFilter() as never)).map((r) => r._id));
      expect(visible(q.getFilter())).not.toContain('selorg-1');
      expect(visible(q.getFilter())).not.toContain('legacy-1');
    }
  });

  it('Selorg queries keep matching legacy rows', () => {
    const q = Order.find({ customerId: 'c1' });
    applyTenantToQuery(q as never, 'selorg');
    expect(visible(q.getFilter())).toEqual(['legacy-1', 'selorg-1']);
  });

  it('updates cannot move a row to another tenant', () => {
    const q = Order.updateMany({ customerId: 'c1' }, { $set: { status: 'x', tenant: 'selorg' }, tenant: 'selorg' });
    applyTenantToQuery(q as never, 'sodakku');
    const update = q.getUpdate() as Record<string, Record<string, unknown>>;
    expect(update.$set).toEqual({ status: 'x' });
    expect(JSON.stringify(update)).not.toContain('selorg');
    expect(visible(q.getFilter())).toEqual(['sodakku-1']);
  });

  it('upserts are stamped with the current tenant', () => {
    const q = Order.findOneAndUpdate({ customerId: 'c9' }, { $set: { status: 'new' } }, { upsert: true });
    applyTenantToQuery(q as never, 'sodakku');
    expect((q.getUpdate() as Record<string, Record<string, unknown>>).$setOnInsert).toMatchObject({ tenant: 'sodakku' });

    const s = Order.findOneAndUpdate({ customerId: 'c9' }, { $set: { status: 'new' }, $setOnInsert: { tenant: 'sodakku' } }, { upsert: true });
    applyTenantToQuery(s as never, 'selorg');
    expect((s.getUpdate() as Record<string, Record<string, unknown>>).$setOnInsert?.tenant).toBeUndefined();
  });

  it('replace keeps the row in the current tenant', () => {
    const q = Order.findOneAndReplace({ _id: 'sodakku-1' }, { customerId: 'c1', tenant: 'selorg' });
    applyTenantToQuery(q as never, 'sodakku');
    expect((q.getUpdate() as Record<string, unknown>).tenant).toBe('sodakku');

    const s = Order.findOneAndReplace({ _id: 'selorg-1' }, { customerId: 'c1', tenant: 'sodakku' });
    applyTenantToQuery(s as never, 'selorg');
    expect((s.getUpdate() as Record<string, unknown>).tenant).toBeUndefined();
  });

  it('guardUpdate leaves pipeline updates untouched and strips every operator', () => {
    expect(guardUpdate(null, 'sodakku', false)).toBeNull();
    const out = guardUpdate({ $unset: { tenant: 1 }, $rename: { tenant: 'x' }, $inc: { total: 1 } }, 'sodakku', false)!;
    expect(out).toEqual({ $unset: {}, $rename: {}, $inc: { total: 1 } });
  });

  it('the plugin adds a non-selected tenant path', () => {
    const path = schema.path('tenant') as unknown as { options: { select: boolean } };
    expect(path.options.select).toBe(false);
  });
});

describe('aggregation', () => {
  it('prepends the tenant match', () => {
    const out = scopePipeline([{ $match: { status: 'placed' } }, { $group: { _id: '$status', n: { $sum: 1 } } }], 'sodakku');
    expect(out[0]).toEqual({ $match: { tenant: 'sodakku' } });
    expect(out).toHaveLength(3);
  });

  it('keeps must-be-first stages first', () => {
    const geo = { $geoNear: { near: { type: 'Point', coordinates: [0, 0] }, distanceField: 'd' } } as unknown as PipelineStage;
    const out = scopePipeline([geo], 'sodakku');
    expect(out[0]).toBe(geo);
    expect(out[1]).toEqual({ $match: { tenant: 'sodakku' } });
  });

  it('scopes $lookup, $unionWith, $graphLookup and lookups inside $facet', () => {
    const out = scopePipeline(
      [
        { $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'c' } },
        { $unionWith: 'archived_orders' },
        { $graphLookup: { from: 'stores', startWith: '$s', connectFromField: 'p', connectToField: '_id', as: 'g' } },
        { $facet: { a: [{ $lookup: { from: 'riders', localField: 'r', foreignField: '_id', as: 'r' } }] } },
      ] as unknown as PipelineStage[],
      'sodakku',
    ) as unknown as Record<string, Record<string, unknown>>[];
    const own = { $match: { tenant: 'sodakku' } };
    expect((out[1].$lookup.pipeline as unknown[])[0]).toEqual(own);
    expect(out[2].$unionWith).toEqual({ coll: 'archived_orders', pipeline: [own] });
    expect(out[3].$graphLookup.restrictSearchWithMatch).toEqual({ tenant: 'sodakku' });
    const facetLookup = (out[4].$facet.a as Record<string, Record<string, unknown>>[])[0].$lookup;
    expect((facetLookup.pipeline as unknown[])[0]).toEqual(own);
  });

  it('the aggregate hook rewrites the pipeline in the current tenant', async () => {
    const agg = Order.aggregate([{ $match: { status: 'placed' } }]);
    type ExecPre = (n: string, ctx: unknown, args: unknown[], cb: (err?: Error) => void) => void;
    const hooks = (schema as unknown as { s: { hooks: { execPre: ExecPre } } }).s.hooks;
    await runWithTenant(
      'sodakku',
      () => new Promise<void>((resolve, reject) => hooks.execPre('aggregate', agg, [], (err) => (err ? reject(err) : resolve()))),
    );
    expect(agg.pipeline()[0]).toEqual({ $match: { tenant: 'sodakku' } });
  });
});

describe('writes', () => {
  it('new partner rows are stamped; new Selorg rows stay field-less like legacy rows', () => {
    const partner = fakeDoc({ isNew: true });
    expect(tenantSaveError(partner, 'sodakku')).toBeNull();
    expect(partner.tenant).toBe('sodakku');

    const selorg = fakeDoc({ isNew: true });
    expect(tenantSaveError(selorg, 'selorg')).toBeNull();
    expect(selorg.tenant).toBeUndefined();
  });

  it('a new row claiming another tenant is refused', () => {
    expect(tenantSaveError(fakeDoc({ isNew: true, tenant: 'selorg' }), 'sodakku')?.message).toBe('Cross-tenant write refused.');
    expect(tenantSaveError(fakeDoc({ isNew: true, tenant: 'sodakku' }), 'selorg')?.message).toBe('Cross-tenant write refused.');
  });

  it('a row cannot change tenant', () => {
    expect(tenantSaveError(fakeDoc({ isNew: false, tenant: 'sodakku', modified: true }), 'sodakku')?.message).toBe(
      'A row cannot move between tenants.',
    );
  });

  it('saving a loaded row of another tenant is refused', () => {
    expect(tenantSaveError(fakeDoc({ isNew: false, tenant: 'selorg' }), 'sodakku')?.message).toBe('Cross-tenant write refused.');
    expect(tenantSaveError(fakeDoc({ isNew: false, tenant: 'sodakku' }), 'selorg')?.message).toBe('Cross-tenant write refused.');
  });

  it('saving an existing row whose tenant was not selected is filtered to the current tenant', () => {
    const doc = fakeDoc({ isNew: false });
    expect(tenantSaveError(doc, 'sodakku')).toBeNull();
    expect(visible({ _id: 'legacy-1', ...doc.$where })).toEqual([]);
    expect(visible({ _id: 'selorg-1', ...doc.$where })).toEqual([]);
    expect(visible({ _id: 'sodakku-1', ...doc.$where })).toEqual(['sodakku-1']);

    const selorgDoc = fakeDoc({ isNew: false });
    expect(tenantSaveError(selorgDoc, 'selorg')).toBeNull();
    expect(visible({ _id: 'legacy-1', ...selorgDoc.$where })).toEqual(['legacy-1']);
    expect(visible({ _id: 'sodakku-1', ...selorgDoc.$where })).toEqual([]);
  });

  it('the real save hook filters a hydrated Mongoose document to the current tenant', async () => {
    type ExecPre = (n: string, ctx: unknown, args: unknown[], cb: (err?: Error) => void) => void;
    const hooks = (schema as unknown as { s: { hooks: { execPre: ExecPre } } }).s.hooks;
    const loaded = Order.hydrate({ _id: new mongoose.Types.ObjectId(), status: 'placed' });
    await runWithTenant(
      'sodakku',
      () => new Promise<void>((resolve, reject) => hooks.execPre('save', loaded, [{}], (err) => (err ? reject(err) : resolve()))),
    );
    expect((loaded as unknown as { $where: unknown }).$where).toEqual({ tenant: 'sodakku' });
  });

  it('embedded documents are not stamped', () => {
    const sub = fakeDoc({ isNew: true, sub: true });
    expect(tenantSaveError(sub, 'sodakku')).toBeNull();
    expect(sub.tenant).toBeUndefined();
  });

  it('insertMany overrides any caller-supplied tenant', () => {
    const docs: Record<string, unknown>[] = [{ a: 1 }, { a: 2, tenant: 'selorg' }];
    stampInsertDocs(docs, 'sodakku');
    expect(docs.map((d) => d.tenant)).toEqual(['sodakku', 'sodakku']);

    const selorgDocs: Record<string, unknown>[] = [{ a: 1 }, { a: 2, tenant: 'sodakku' }];
    stampInsertDocs(selorgDocs, 'selorg');
    expect(selorgDocs.every((d) => !('tenant' in d))).toBe(true);
  });
});
