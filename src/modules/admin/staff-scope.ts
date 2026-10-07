import type { Request } from 'express';
import { AppError } from '../../utils/AppError';
import { scopeKeys } from '../../middleware/scope.middleware';
import { identifiersForKeys } from '../locations/location-registry.service';

/** Location ids and codes this request may read. `null` means a global caller sees every store. */
export async function darkStoreCandidates(req: Request): Promise<string[] | null> {
  const keys = scopeKeys(req, 'darkstore');
  if (keys === null) return null;
  const { ids, values } = await identifiersForKeys(keys);
  return [...new Set([...keys, ...ids, ...values].map((value) => value.trim()).filter(Boolean))];
}

function matches(value: unknown, candidates: string[]): boolean {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return false;
  return candidates.some((candidate) => candidate.toLowerCase() === raw);
}

/** Refuse when a location-scoped caller touches a store that is not theirs. */
export async function assertDarkStoreAccess(req: Request, ...values: unknown[]): Promise<void> {
  const candidates = await darkStoreCandidates(req);
  if (candidates === null) return;
  if (values.some((value) => matches(value, candidates))) return;
  throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
}

/** Extra Mongo filter for staff rows stored against a dark store id or code. */
export async function darkStoreStaffFilter(req: Request, fields: string[]): Promise<Record<string, unknown> | null> {
  const candidates = await darkStoreCandidates(req);
  if (candidates === null) return null;
  if (candidates.length === 0 || fields.length === 0) return { _id: { $exists: false } };
  return { $or: fields.map((field) => ({ [field]: { $in: candidates } })) };
}

/**
 * Warehouse ids and codes this request may read. `null` = global caller.
 * Warehouse-scoped callers get their own warehouses. Dark-store-scoped callers get read-only
 * visibility of the warehouses that supply their stores (goods requests), nothing else.
 */
export async function warehouseCandidates(req: Request): Promise<string[] | null> {
  const own = scopeKeys(req, 'warehouse');
  if (own === null) return null;
  const keys = [...own];
  const stores = scopeKeys(req, 'darkstore') ?? [];
  if (stores.length) {
    const { DarkStore } = await import('../store/dark-store.model');
    const storeIds = await darkStoreCandidates(req);
    const supplying = await DarkStore.find({
      $or: [{ code: { $in: storeIds ?? [] } }, { _id: { $in: (storeIds ?? []).filter((v) => /^[a-f0-9]{24}$/i.test(v)) } }],
    })
      .select('warehouseId')
      .lean();
    for (const s of supplying) if (s.warehouseId) keys.push(String(s.warehouseId));
  }
  const { ids, values } = await identifiersForKeys(keys);
  return [...new Set([...keys, ...ids, ...values].map((value) => value.trim()).filter(Boolean))];
}

/** Warehouse ids this request may *write* to — only a warehouse's own staff (or global). */
export async function ownWarehouseCandidates(req: Request): Promise<string[] | null> {
  const own = scopeKeys(req, 'warehouse');
  if (own === null) return null;
  const { ids, values } = await identifiersForKeys(own);
  return [...new Set([...own, ...ids, ...values].map((value) => value.trim()).filter(Boolean))];
}

/** Refuse when a location-scoped caller touches a warehouse outside its scope. */
export async function assertWarehouseAccess(req: Request, mode: 'read' | 'write', ...values: unknown[]): Promise<void> {
  const candidates = mode === 'write' ? await ownWarehouseCandidates(req) : await warehouseCandidates(req);
  if (candidates === null) return;
  if (values.some((value) => matches(value, candidates))) return;
  throw AppError.forbidden('You do not have access to this warehouse.', 'SCOPE_VIOLATION');
}

/**
 * Every identifier a store-scoped caller's stores are known by — ids, codes, scope keys and
 * display names (dark store + picker work location) — lowercased. `null` = global caller.
 * Used where legacy records reference a store by name (rider hub/zone labels).
 */
export async function darkStoreIdentity(req: Request): Promise<Set<string> | null> {
  const candidates = await darkStoreCandidates(req);
  if (candidates === null) return null;
  const out = new Set(candidates.map((v) => v.toLowerCase()));
  if (candidates.length === 0) return out;
  const objectIds = candidates.filter((v) => /^[a-f0-9]{24}$/i.test(v));
  const { DarkStore } = await import('../store/dark-store.model');
  const { PickerWorkLocation } = await import('../picker/picker.models');
  const [stores, hubs] = await Promise.all([
    DarkStore.find({ $or: [{ code: { $in: candidates } }, { _id: { $in: objectIds } }] }).select('name code').lean(),
    PickerWorkLocation.find({ $or: [{ warehouseKey: { $in: candidates } }, { _id: { $in: objectIds } }] }).select('name warehouseKey').lean(),
  ]);
  for (const s of stores as Array<{ name?: string; code?: string }>) {
    if (s.name) out.add(s.name.trim().toLowerCase());
    if (s.code) out.add(s.code.trim().toLowerCase());
  }
  for (const h of hubs as Array<{ name?: string; warehouseKey?: string }>) {
    if (h.name) out.add(h.name.trim().toLowerCase());
    if (h.warehouseKey) out.add(h.warehouseKey.trim().toLowerCase());
  }
  return out;
}
