import { AsyncLocalStorage } from 'async_hooks';
import { DEFAULT_BRAND, type BrandKey } from '../config/brands';

/**
 * The tenant a unit of work runs as. Set only by server code (brand.middleware.ts from the
 * server-side origin table, or a job that loops tenants explicitly). Work with no context —
 * background jobs, scripts, Selorg requests — runs as Selorg.
 */
const storage = new AsyncLocalStorage<{ tenant: BrandKey }>();

export function runWithTenant<T>(tenant: BrandKey, fn: () => T): T {
  return storage.run({ tenant }, fn);
}

export function currentTenant(): BrandKey {
  return storage.getStore()?.tenant ?? DEFAULT_BRAND;
}
