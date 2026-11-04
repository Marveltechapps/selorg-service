import { AsyncLocalStorage } from 'async_hooks';

/** Bounded allowlist route label for Mongo checkout attribution (no URLs / IDs / PII). */
export type PerfRouteLabel =
  | 'GET /api/v1/picker/shared-orders/assignorders'
  | 'GET /api/v1/picker/profile'
  | 'GET /api/v1/customer/user/profile'
  | 'GET /api/v1/customer/categories'
  | 'GET /api/v1/customer/products/search'
  | 'other';

export type PerfRequestStore = { route: PerfRouteLabel };

export const perfRequestContext = new AsyncLocalStorage<PerfRequestStore>();

export function getPerfRouteLabel(): PerfRouteLabel {
  return perfRequestContext.getStore()?.route || 'other';
}

export function runWithPerfRoute<T>(route: PerfRouteLabel, fn: () => T): T {
  return perfRequestContext.run({ route }, fn);
}
