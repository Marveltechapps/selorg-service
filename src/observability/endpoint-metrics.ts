import type { Request, Response, NextFunction } from 'express';
import { LatencyStats } from './latency-stats';
import { isPerfInstrumentationEnabled } from './perf.config';
import { runWithPerfRoute } from './perf-request-context';

export type EndpointKey =
  | 'GET /api/v1/picker/shared-orders/assignorders'
  | 'GET /api/v1/picker/profile'
  | 'GET /api/v1/customer/user/profile'
  | 'GET /api/v1/customer/categories'
  | 'GET /api/v1/customer/products/search';

type EndpointBucket = {
  key: EndpointKey;
  latency: LatencyStats;
  statuses: Record<string, number>;
  timeoutBand: number;
};

const buckets = new Map<EndpointKey, EndpointBucket>();

function bucket(key: EndpointKey): EndpointBucket {
  let b = buckets.get(key);
  if (!b) {
    b = { key, latency: new LatencyStats(2_000), statuses: {}, timeoutBand: 0 };
    buckets.set(key, b);
  }
  return b;
}

export function resetEndpointMetricsForTests(): void {
  buckets.clear();
}

/** Map request path to a tracked endpoint key (no query string / no PII). */
export function resolveTrackedEndpoint(method: string, path: string): EndpointKey | null {
  const m = method.toUpperCase();
  const p = path.split('?')[0];
  if (m === 'GET' && (p === '/api/v1/picker/shared-orders/assignorders' || p.endsWith('/shared-orders/assignorders'))) {
    return 'GET /api/v1/picker/shared-orders/assignorders';
  }
  if (m === 'GET' && (p === '/api/v1/picker/profile' || p.endsWith('/picker/profile'))) {
    return 'GET /api/v1/picker/profile';
  }
  if (m === 'GET' && (p === '/api/v1/customer/user/profile' || p.endsWith('/customer/user/profile'))) {
    return 'GET /api/v1/customer/user/profile';
  }
  if (m === 'GET' && (p === '/api/v1/customer/categories' || p.endsWith('/customer/categories'))) {
    return 'GET /api/v1/customer/categories';
  }
  if (m === 'GET' && (p === '/api/v1/customer/products/search' || p.includes('/customer/products/search'))) {
    return 'GET /api/v1/customer/products/search';
  }
  return null;
}

export function recordEndpointSample(key: EndpointKey, durationMs: number, statusCode: number): void {
  if (!isPerfInstrumentationEnabled()) return;
  const b = bucket(key);
  b.latency.record(durationMs);
  const s = String(statusCode || 0);
  b.statuses[s] = (b.statuses[s] || 0) + 1;
  // Server-side proxy for k6 15s timeout band (no client status available here).
  if (durationMs >= 15_000) b.timeoutBand += 1;
}

/**
 * Lightweight middleware: records duration for prioritized routes only.
 * Does not log bodies, tokens, or query strings.
 * Runs the rest of the request under AsyncLocalStorage so Mongo checkout
 * events can attribute to this allowlisted route (Phase 26 D1).
 */
export function endpointPerfMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!isPerfInstrumentationEnabled()) return next();
  const key = resolveTrackedEndpoint(req.method, req.path || req.url || '');
  if (!key) return next();
  const started = Date.now();
  runWithPerfRoute(key, () => {
    res.on('finish', () => {
      try {
        recordEndpointSample(key, Date.now() - started, res.statusCode);
      } catch {
        /* never break responses */
      }
    });
    next();
  });
}

export function getEndpointMetricsSnapshot(): {
  enabled: boolean;
  endpoints: Array<{
    route: EndpointKey;
    requests: number;
    statuses: Record<string, number>;
    timeoutBandCount: number;
    latency: ReturnType<LatencyStats['snapshot']>;
  }>;
} {
  if (!isPerfInstrumentationEnabled()) {
    return { enabled: false, endpoints: [] };
  }
  const endpoints = [...buckets.values()].map((b) => ({
    route: b.key,
    requests: b.latency.count,
    statuses: { ...b.statuses },
    timeoutBandCount: b.timeoutBand,
    latency: b.latency.snapshot(),
  }));
  return { enabled: true, endpoints };
}
