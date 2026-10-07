/**
 * Builds the location scope for an admin identity at login time.
 *
 * The scope is derived here, server-side, from the user's stored assignment
 * (`hubKey` / `primaryStoreId` / `assignedStores`) and signed into the JWT. Nothing downstream
 * may widen it: `middleware/scope.middleware.ts` lets a caller-supplied key only *narrow* an
 * existing scope. A location role that resolves to zero locations gets an empty key list and
 * is refused at login — the previous behaviour of silently falling back to a default warehouse
 * (DASHBOARD_WAREHOUSE_KEY → 'chennai-hub') is what put every warehouse manager on one hub.
 *
 * Keys are stored **verbatim** as the operational collections hold them (`chennai-hub`,
 * `DS-Adyar-01`), because those legacy slugs have no derivable relationship to the
 * `WarehouseLocation.code` / `DarkStore.code` registry values (`WH-CHE-009`, `CHN`). Isolation
 * does not require a registry entry — it requires that the key come from the identity and that
 * a request cannot widen it. The registry is therefore used to *enrich and validate* a key
 * (type, display name, active flag) and never to block one it does not happen to know.
 */
import { createHash } from 'crypto';
import { normalizeRoleKey } from '../../config/permissions';
import { resolveLocation, toScopeKey } from '../locations/location-registry.service';
import type { AdminScope, LocationType } from '../../types/express';

/** Roles that always see every location. */
const GLOBAL_ROLES = new Set(['super_admin', 'superadmin']);

/**
 * Roles that are network-wide by default but are confined to their assignment when one is
 * recorded: an Operations Admin given a store group, or a Rider Manager given the hubs
 * (dark stores) their riders work from. Rider "zones" in this data are delivery polygons with
 * no stored link to riders or orders; the hub is the real operational boundary.
 */
const OPTIONALLY_SCOPED_ROLES: Record<string, LocationType[]> = {
  admin: ['warehouse', 'darkstore'],
  operations_admin: ['warehouse', 'darkstore'],
  ops_admin: ['warehouse', 'darkstore'],
  rider: ['darkstore'],
  rider_manager: ['darkstore'],
  rider_ops: ['darkstore'],
  delivery_manager: ['darkstore'],
};

/** Roles confined to one location class. Anything absent here is a non-location role. */
const ROLE_LOCATION_TYPES: Record<string, LocationType[]> = {
  warehouse: ['warehouse'],
  warehouse_ops: ['warehouse'],
  warehouse_manager: ['warehouse'],
  darkstore: ['darkstore'],
  store_manager: ['darkstore'],
  dark_store_manager: ['darkstore'],
  stall_manager: ['darkstore'],
  // Factories share the hub key space with warehouses, so they scope as the warehouse class.
  production: ['warehouse'],
};

export interface ScopeInput {
  role?: string | null;
  assignedStores?: string[];
  primaryStoreId?: string | null;
  hubKey?: string | null;
  /** Opt-in confinement for Operations Admin / Rider Manager. */
  restrictToAssignment?: boolean | null;
}

/**
 * Stable fingerprint of everything that decides a user's location scope. Signed into the token
 * and compared on every request, so moving a manager to another store (or tightening an
 * Operations Admin) ends the old session instead of leaving the wider scope valid until expiry.
 */
export function scopeFingerprint(input: ScopeInput): string {
  const refs = [...new Set([input.hubKey, input.primaryStoreId, ...(input.assignedStores ?? [])].map((r) => toScopeKey(String(r ?? ''))).filter(Boolean))].sort();
  const basis = JSON.stringify({ refs, restrict: Boolean(input.restrictToAssignment) });
  return createHash('sha1').update(basis).digest('hex').slice(0, 16);
}

/** True when this role is confined to specific locations rather than seeing all of them. */
export function isLocationScopedRole(role?: string | null): boolean {
  const key = normalizeRoleKey(role);
  return !GLOBAL_ROLES.has(key) && (ROLE_LOCATION_TYPES[key]?.length ?? 0) > 0;
}

/** True when this role may be confined to an assignment but is network-wide without one. */
export function isOptionallyScopedRole(role?: string | null): boolean {
  return Boolean(OPTIONALLY_SCOPED_ROLES[normalizeRoleKey(role)]);
}

/** Case/punctuation-insensitive comparison of two location keys. */
export function sameLocationKey(a: string, b: string): boolean {
  return toScopeKey(a) === toScopeKey(b) && toScopeKey(a) !== '';
}

export async function buildScopeForUser(input: ScopeInput): Promise<AdminScope> {
  const role = normalizeRoleKey(input.role);

  if (GLOBAL_ROLES.has(role)) {
    return { mode: 'global', types: ['warehouse', 'darkstore'], warehouseKeys: [], storeIds: [], primary: null };
  }

  if (OPTIONALLY_SCOPED_ROLES[role] && !input.restrictToAssignment) {
    // Not restricted (the default): Operations Admin sees every location. A Rider Manager is not
    // confined to a location but holds no location types, as before. Stored assignments are
    // ignored until an administrator explicitly turns on "Restrict to assigned locations".
    return role.startsWith('rider') || role === 'delivery_manager'
      ? { mode: 'global', types: [], warehouseKeys: [], storeIds: [], primary: null }
      : { mode: 'global', types: ['warehouse', 'darkstore'], warehouseKeys: [], storeIds: [], primary: null };
  }

  const types = ROLE_LOCATION_TYPES[role] ?? OPTIONALLY_SCOPED_ROLES[role] ?? [];
  if (types.length === 0) {
    // Non-location role (finance, merch, support): not confined to a location, but granted no
    // location key either, so `requireScope` refuses it on warehouse/darkstore routes.
    return { mode: 'global', types: [], warehouseKeys: [], storeIds: [], primary: null };
  }

  const refs = [
    ...new Set([input.hubKey, input.primaryStoreId, ...(input.assignedStores ?? [])].map((r) => String(r ?? '').trim()).filter(Boolean)),
  ];

  const warehouseKeys: string[] = [];
  const storeIds: string[] = [];

  for (const ref of refs) {
    // Registry hit tells us the location's real class and whether it is still active.
    const known = await resolveLocation(ref);
    if (known && !known.active) continue;

    const type: LocationType = known?.type ?? (types[0] as LocationType);
    if (!types.includes(type)) continue;

    const bucket = type === 'warehouse' ? warehouseKeys : storeIds;
    if (!bucket.some((k) => sameLocationKey(k, ref))) bucket.push(ref);
  }

  const primaryRef = String(input.primaryStoreId || input.hubKey || input.assignedStores?.[0] || '').trim();
  const primaryInWarehouse = warehouseKeys.find((k) => sameLocationKey(k, primaryRef));
  const primaryInStores = storeIds.find((k) => sameLocationKey(k, primaryRef));

  let primary: AdminScope['primary'] = null;
  if (primaryInWarehouse) primary = { type: 'warehouse', key: primaryInWarehouse };
  else if (primaryInStores) primary = { type: 'darkstore', key: primaryInStores };
  else if (warehouseKeys[0]) primary = { type: 'warehouse', key: warehouseKeys[0] };
  else if (storeIds[0]) primary = { type: 'darkstore', key: storeIds[0] };

  return { mode: 'location', types, warehouseKeys, storeIds, primary };
}

/** True when a location role resolved to no usable location — login must be refused. */
export function scopeIsUnassigned(scope: AdminScope): boolean {
  return scope.mode === 'location' && scope.warehouseKeys.length === 0 && scope.storeIds.length === 0;
}

/** Narrow an untrusted `scope` claim off a JWT into a usable AdminScope. */
export function parseScopeClaim(raw: unknown): AdminScope | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (c.mode !== 'global' && c.mode !== 'location') return null;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const types = strings(c.types).filter((t): t is LocationType => t === 'warehouse' || t === 'darkstore');

  let primary: AdminScope['primary'] = null;
  if (c.primary && typeof c.primary === 'object') {
    const p = c.primary as Record<string, unknown>;
    if ((p.type === 'warehouse' || p.type === 'darkstore') && typeof p.key === 'string' && p.key) {
      primary = { type: p.type, key: p.key };
    }
  }

  return {
    mode: c.mode,
    types,
    warehouseKeys: strings(c.warehouseKeys),
    storeIds: strings(c.storeIds),
    primary,
  };
}
