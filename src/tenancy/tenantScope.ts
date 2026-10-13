import type { Query, Schema, PipelineStage } from 'mongoose';
import { DEFAULT_BRAND, type BrandKey } from '../config/brands';
import { currentTenant } from './tenantContext';

/**
 * Row-level tenant isolation on the one shared database.
 *
 * Every scoped collection gets a `tenant` field. Selorg rows — legacy and new — carry no field,
 * so existing data keeps working without a backfill. A partner tenant only ever matches its own
 * explicit value.
 *
 * The caller's filter is combined with `$and`, so a filter that names `tenant` itself cannot
 * widen the scope.
 */
export const TENANT_FIELD = 'tenant';

export function isTenantScopingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.TENANT_SCOPING_ENABLED || '').trim().toLowerCase() === 'true';
}

export function tenantFilter(tenant: BrandKey): Record<string, unknown> {
  return tenant === DEFAULT_BRAND ? { [TENANT_FIELD]: { $in: [null, DEFAULT_BRAND] } } : { [TENANT_FIELD]: tenant };
}

export function scopeFilter(filter: Record<string, unknown> | undefined | null, tenant: BrandKey): Record<string, unknown> {
  const own = tenantFilter(tenant);
  if (!filter || Object.keys(filter).length === 0) return own;
  return { $and: [filter, own] };
}

/** Stages MongoDB requires to be first in a pipeline. */
const MUST_BE_FIRST = new Set(['$geoNear', '$search', '$searchMeta', '$vectorSearch', '$collStats', '$indexStats', '$currentOp', '$listSessions', '$changeStream']);

const stageName = (stage: Record<string, unknown>): string => Object.keys(stage)[0] ?? '';

/**
 * Adds a tenant `$match` after any must-be-first stage, and scopes the collections a pipeline
 * reaches indirectly (`$lookup`, `$unionWith`, `$graphLookup`).
 */
export function scopePipeline(pipeline: PipelineStage[], tenant: BrandKey): PipelineStage[] {
  const out = pipeline.map((stage) => scopeIndirectStage(stage as unknown as Record<string, unknown>, tenant) as unknown as PipelineStage);
  const match = { $match: tenantFilter(tenant) } as PipelineStage;
  const insertAt = out.length > 0 && MUST_BE_FIRST.has(stageName(out[0] as unknown as Record<string, unknown>)) ? 1 : 0;
  out.splice(insertAt, 0, match);
  return out;
}

function scopeIndirectStage(stage: Record<string, unknown>, tenant: BrandKey): Record<string, unknown> {
  const name = stageName(stage);
  const body = stage[name] as Record<string, unknown> | string | undefined;
  if (name === '$lookup' && body && typeof body === 'object') {
    const inner = Array.isArray(body.pipeline) ? (body.pipeline as PipelineStage[]) : [];
    return { $lookup: { ...body, pipeline: scopePipeline(inner, tenant) } };
  }
  if (name === '$unionWith') {
    const spec = typeof body === 'string' ? { coll: body } : (body as Record<string, unknown>);
    const inner = Array.isArray(spec.pipeline) ? (spec.pipeline as PipelineStage[]) : [];
    return { $unionWith: { ...spec, pipeline: scopePipeline(inner, tenant) } };
  }
  if (name === '$graphLookup' && body && typeof body === 'object') {
    const restrict = body.restrictSearchWithMatch as Record<string, unknown> | undefined;
    return { $graphLookup: { ...body, restrictSearchWithMatch: scopeFilter(restrict, tenant) } };
  }
  if (name === '$facet' && body && typeof body === 'object') {
    // Facet sub-pipelines read the already-scoped input; only their indirect stages need scoping.
    const facets: Record<string, unknown> = {};
    for (const [k, sub] of Object.entries(body)) {
      facets[k] = (sub as Record<string, unknown>[]).map((s) => scopeIndirectStage(s, tenant));
    }
    return { $facet: facets };
  }
  return stage;
}

/** Strips any attempt to change a row's tenant and stamps upserted rows with the current tenant. */
export function guardUpdate(update: Record<string, unknown> | null | undefined, tenant: BrandKey, upsert: boolean): Record<string, unknown> | null | undefined {
  if (!update || Array.isArray(update)) return update;
  const next: Record<string, unknown> = { ...update };
  delete next[TENANT_FIELD];
  for (const op of ['$set', '$unset', '$rename', '$setOnInsert', '$inc', '$push', '$addToSet', '$pull', '$min', '$max', '$mul', '$currentDate']) {
    const body = next[op];
    if (body && typeof body === 'object' && TENANT_FIELD in (body as Record<string, unknown>)) {
      const copy = { ...(body as Record<string, unknown>) };
      delete copy[TENANT_FIELD];
      next[op] = copy;
    }
  }
  if (upsert && tenant !== DEFAULT_BRAND) {
    next.$setOnInsert = { ...((next.$setOnInsert as Record<string, unknown>) || {}), [TENANT_FIELD]: tenant };
  }
  return next;
}

const FILTER_OPS = [
  'count',
  'countDocuments',
  'deleteMany',
  'deleteOne',
  'distinct',
  'find',
  'findOne',
  'findOneAndDelete',
  'findOneAndRemove',
  'findOneAndReplace',
  'findOneAndUpdate',
  'replaceOne',
  'updateMany',
  'updateOne',
] as const;

const UPDATE_OPS = new Set(['findOneAndUpdate', 'updateMany', 'updateOne']);

/** Applies the tenant to a query in place. Exported so it can be verified without a database. */
export function applyTenantToQuery(query: Query<unknown, unknown>, tenant: BrandKey = currentTenant()): void {
  query.setQuery(scopeFilter(query.getFilter() as Record<string, unknown>, tenant));
  const op = (query as unknown as { op?: string }).op ?? '';
  if (UPDATE_OPS.has(op)) {
    const upsert = Boolean((query.getOptions() as Record<string, unknown>).upsert);
    query.setUpdate(guardUpdate(query.getUpdate() as Record<string, unknown>, tenant, upsert) as never);
  }
  if (op === 'findOneAndReplace' || op === 'replaceOne') {
    const replacement = query.getUpdate() as Record<string, unknown> | null;
    if (replacement) {
      const { [TENANT_FIELD]: _dropped, ...rest } = replacement;
      query.setUpdate((tenant === DEFAULT_BRAND ? rest : { ...rest, [TENANT_FIELD]: tenant }) as never);
    }
  }
}

/**
 * Global plugin. Registered only when TENANT_SCOPING_ENABLED=true (see register.ts), so Selorg
 * queries are untouched until isolation is switched on deliberately.
 *
 * Not covered by Mongoose middleware and therefore audited separately: Model.bulkWrite,
 * Model.collection.* raw driver calls, $out / $merge targets.
 */
export function tenantScopePlugin(schema: Schema): void {
  if (schema.path(TENANT_FIELD)) return;
  schema.add({ [TENANT_FIELD]: { type: String, select: false } });

  for (const op of FILTER_OPS) {
    schema.pre(op as never, function (this: Query<unknown, unknown>) {
      applyTenantToQuery(this);
    });
  }

  schema.pre('estimatedDocumentCount' as never, function () {
    if (currentTenant() !== DEFAULT_BRAND) {
      throw new Error('estimatedDocumentCount cannot be tenant-scoped; use countDocuments.');
    }
  });

  schema.pre('aggregate', function () {
    const pipeline = this.pipeline();
    const scoped = scopePipeline(pipeline, currentTenant());
    pipeline.splice(0, pipeline.length, ...scoped);
  });

  schema.pre('save', function (next) {
    next(tenantSaveError(this as unknown as SavableDoc, currentTenant()) ?? undefined);
  });

  schema.pre('insertMany', function (next, docs: unknown) {
    stampInsertDocs(docs, currentTenant());
    next();
  });
}

export interface SavableDoc {
  isNew: boolean;
  $isSubdocument?: boolean;
  /** Extra filter Mongoose adds to the update it issues when saving an existing document. */
  $where?: Record<string, unknown>;
  get(path: string): unknown;
  set(path: string, value: unknown): unknown;
  isModified(path: string): boolean;
}

/**
 * New rows: a partner's rows are stamped; Selorg rows are left without the field, exactly like
 * legacy rows, so a later `{ tenant, key }` unique index keeps Selorg's uniqueness intact.
 *
 * Existing rows: saving bypasses query middleware and `tenant` is usually not selected, so the
 * tenant filter is attached through `$where`; saving another tenant's row then matches nothing.
 */
export function tenantSaveError(doc: SavableDoc, tenant: BrandKey): Error | null {
  if (doc.$isSubdocument) return null;
  const own = doc.get(TENANT_FIELD);
  if (doc.isNew) {
    if (own !== undefined && own !== null && own !== tenant) return new Error('Cross-tenant write refused.');
    if (tenant === DEFAULT_BRAND) doc.set(TENANT_FIELD, undefined);
    else doc.set(TENANT_FIELD, tenant);
    return null;
  }
  if (doc.isModified(TENANT_FIELD)) return new Error('A row cannot move between tenants.');
  if (own !== undefined && own !== null && own !== tenant) return new Error('Cross-tenant write refused.');
  doc.$where = { ...(doc.$where || {}), ...tenantFilter(tenant) };
  return null;
}

/** insertMany writes the current tenant (none for Selorg), overriding anything the caller supplied. */
export function stampInsertDocs(docs: unknown, tenant: BrandKey): void {
  const list = Array.isArray(docs) ? docs : [docs];
  for (const doc of list as Record<string, unknown>[]) {
    if (!doc || typeof doc !== 'object') continue;
    if (tenant === DEFAULT_BRAND) delete doc[TENANT_FIELD];
    else doc[TENANT_FIELD] = tenant;
  }
}
