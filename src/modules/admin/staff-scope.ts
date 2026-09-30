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
