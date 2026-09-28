/**
 * Canonical location registry — the single source of truth for "which warehouse / dark store
 * is this?" across the dashboard API.
 *
 * Three identifier spaces exist in the data and none of them agreed with each other before
 * this module: warehouse operational rows key off a lowercase `warehouseKey` slug
 * (`chennai-hub`), the warehouse/dark-store registries key off an uppercase `code`
 * (`WH-CHN-01`), and dark-store operational rows key off `store_id` (`DS-Adyar-01`).
 * `toScopeKey` collapses all three into one canonical form, and `resolveLocation` accepts any
 * of (_id | code | legacy store_id | slug) so callers never have to know which space a given
 * string came from.
 *
 * Read paths are hot (every scoped request resolves a key), so the row set is cached for
 * `TTL_MS`. Mutations to the registries must call `invalidateLocationCache()`.
 */
import { Store } from '../store/store.model';
import { DarkStore } from '../store/dark-store.model';
import { WarehouseLocation } from '../warehouse/warehouse.models';

export type LocationType = 'warehouse' | 'darkstore';

export interface CanonicalLocation {
  /** Mongo `_id` as a string. */
  id: string;
  /** Canonical scope key — what JWT scopes and `warehouseKey`/`store_id` columns store. */
  key: string;
  /** Registry code as displayed to operators, e.g. `WH-CHN-01`. */
  code: string;
  name: string;
  type: LocationType;
  active: boolean;
}

/** Canonical scope key: lowercase, runs of non-alphanumerics collapsed to a single '-'. */
export function toScopeKey(raw: string | null | undefined): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Scope key reserved for operational rows the backfill could not attribute to a real
 * location. No role is ever granted this key, so quarantined rows stay invisible rather than
 * leaking to whoever happens to hold the old default.
 */
export const UNASSIGNED_LOCATION_KEY = 'unassigned';

const TTL_MS = 60_000;
let cache: { at: number; rows: CanonicalLocation[]; index: Map<string, LocationIdentifiers> } | null = null;

/**
 * Every identifier that can stand for one location across the collections that reference it.
 * `Order.storeId` is an ObjectId ref to `stores`, dark-store operational rows carry a
 * `store_id` code, and `dark_stores` has its own `_id` — the same physical store can therefore
 * appear under several identifiers, so a scoped order query has to match on all of them.
 */
export interface LocationIdentifiers {
  key: string;
  ids: string[];
  codes: string[];
}

async function build(): Promise<{ rows: CanonicalLocation[]; index: Map<string, LocationIdentifiers> }> {

  const [warehouseLocations, darkStores, stores] = await Promise.all([
    WarehouseLocation.find({}).select('_id code name type status').lean(),
    DarkStore.find({}).select('_id code name isActive').lean(),
    Store.find({ type: { $in: ['warehouse', 'dark_store'] } }).select('_id code name type status').lean(),
  ]);

  const rows: CanonicalLocation[] = [];
  const seen = new Set<string>();
  const push = (row: CanonicalLocation) => {
    if (!row.key || seen.has(row.key)) return;
    seen.add(row.key);
    rows.push(row);
  };

  // `warehouse_locations` is the newer registry, so it wins on key collisions.
  for (const w of warehouseLocations) {
    push({
      id: String(w._id),
      key: toScopeKey(w.code),
      code: w.code,
      name: w.name,
      type: w.type === 'dark_store' ? 'darkstore' : 'warehouse',
      active: Boolean(w.status),
    });
  }
  for (const d of darkStores) {
    push({
      id: String(d._id),
      key: toScopeKey(d.code),
      code: d.code,
      name: d.name,
      type: 'darkstore',
      active: Boolean(d.isActive),
    });
  }
  for (const s of stores) {
    const code = s.code || '';
    push({
      id: String(s._id),
      key: toScopeKey(code || String(s._id)),
      code,
      name: s.name,
      type: s.type === 'warehouse' ? 'warehouse' : 'darkstore',
      active: s.status === 'active',
    });
  }

  // Non-deduped identifier index: a key maps to every _id and code that can denote it.
  const index = new Map<string, LocationIdentifiers>();
  const add = (key: string, id: string, code: string) => {
    if (!key) return;
    const entry = index.get(key) ?? { key, ids: [], codes: [] };
    if (id && !entry.ids.includes(id)) entry.ids.push(id);
    if (code && !entry.codes.includes(code)) entry.codes.push(code);
    index.set(key, entry);
  };
  for (const w of warehouseLocations) add(toScopeKey(w.code), String(w._id), w.code);
  for (const d of darkStores) add(toScopeKey(d.code), String(d._id), d.code);
  for (const st of stores) add(toScopeKey(st.code || String(st._id)), String(st._id), st.code || '');

  return { rows, index };
}

export async function listLocations(): Promise<CanonicalLocation[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.rows;
  const built = await build();
  cache = { at: Date.now(), ...built };
  return cache.rows;
}

async function identifierIndex(): Promise<Map<string, LocationIdentifiers>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.index;
  const built = await build();
  cache = { at: Date.now(), ...built };
  return cache.index;
}

/**
 * Every value that may legitimately appear in a store/warehouse reference column for the given
 * scope keys: the keys themselves, the registry codes, and the ObjectId strings. Used to build
 * `$in` filters for collections that reference a location by id rather than by code.
 */
export async function identifiersForKeys(keys: string[]): Promise<{ ids: string[]; values: string[] }> {
  const index = await identifierIndex();
  const ids: string[] = [];
  const values: string[] = [];
  for (const raw of keys) {
    const key = toScopeKey(raw);
    if (!key) continue;
    if (!values.includes(raw)) values.push(raw);
    const entry = index.get(key);
    if (!entry) continue;
    for (const id of entry.ids) if (!ids.includes(id)) ids.push(id);
    for (const code of entry.codes) if (code && !values.includes(code)) values.push(code);
  }
  return { ids, values };
}

export function invalidateLocationCache(): void {
  cache = null;
}

/** Resolve any of (_id | code | legacy store_id | slug) to one canonical location. */
export async function resolveLocation(ref: string | null | undefined): Promise<CanonicalLocation | null> {
  const needle = String(ref ?? '').trim();
  if (!needle) return null;
  const rows = await listLocations();
  const key = toScopeKey(needle);
  const upper = needle.toUpperCase();
  return rows.find((r) => r.id === needle || (r.code && r.code.toUpperCase() === upper) || r.key === key) ?? null;
}

/** Resolve many refs at once, dropping the ones that do not match a registry row. */
export async function resolveLocations(refs: Array<string | null | undefined>): Promise<CanonicalLocation[]> {
  const resolved = await Promise.all(refs.map((r) => resolveLocation(r)));
  return resolved.filter((r): r is CanonicalLocation => r !== null);
}

/** Registry rows for a set of canonical keys, in registry order — for `/auth/me` payloads. */
export async function locationsForKeys(keys: string[]): Promise<CanonicalLocation[]> {
  if (keys.length === 0) return [];
  const wanted = new Set(keys.map((k) => toScopeKey(k)));
  const rows = await listLocations();
  return rows.filter((r) => wanted.has(r.key));
}
