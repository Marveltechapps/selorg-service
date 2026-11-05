import { getPoolStatistics, type PoolStatistics } from '../database/mongoose';
import { LatencyStats } from './latency-stats';
import { isPerfInstrumentationEnabled } from './perf.config';
import { getPerfRouteLabel, type PerfRouteLabel } from './perf-request-context';
import { logger } from '../utils/logger';

const ALLOWED_ROUTES: PerfRouteLabel[] = [
  'GET /api/v1/picker/shared-orders/assignorders',
  'GET /api/v1/picker/profile',
  'GET /api/v1/customer/user/profile',
  'GET /api/v1/customer/categories',
  'GET /api/v1/customer/products/search',
  'other',
];

type CheckoutStart = { t: number; route: PerfRouteLabel };

const checkoutLatency = new LatencyStats(1_000);
/**
 * FIFO of checkout-start stamps. Driver events lack correlation ids — pairing can
 * mis-attribute under extreme concurrency. Route is captured via AsyncLocalStorage
 * at CheckOutStarted (best-effort attribution, documented limitation).
 */
const checkoutStarts: CheckoutStart[] = [];
let checkoutTimeouts = 0;
let checkoutErrors = 0;
let checkoutStartedTotal = 0;
let checkoutSuccessTotal = 0;
let listenersAttached = false;

const byRoute = new Map<
  PerfRouteLabel,
  { started: number; success: number; failed: number; latency: LatencyStats }
>();

function routeBucket(route: PerfRouteLabel) {
  let b = byRoute.get(route);
  if (!b) {
    b = { started: 0, success: 0, failed: 0, latency: new LatencyStats(500) };
    byRoute.set(route, b);
  }
  return b;
}

function normalizeRoute(raw: string | undefined): PerfRouteLabel {
  if (raw && (ALLOWED_ROUTES as string[]).includes(raw)) return raw as PerfRouteLabel;
  return 'other';
}

export function resetMongoPoolMetricsForTests(): void {
  checkoutLatency.reset();
  checkoutStarts.length = 0;
  checkoutTimeouts = 0;
  checkoutErrors = 0;
  checkoutStartedTotal = 0;
  checkoutSuccessTotal = 0;
  listenersAttached = false;
  byRoute.clear();
}

/**
 * Attach MongoDB driver connection-pool event listeners (idempotent).
 * No-ops when instrumentation is disabled or client is missing.
 * Metrics are derived from driver events only — no Mongo queries.
 */
export function attachMongoPoolInstrumentation(client: unknown): void {
  if (!isPerfInstrumentationEnabled() || listenersAttached || !client) return;
  const c = client as {
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  if (typeof c.on !== 'function') return;

  try {
    c.on('connectionCheckOutStarted', () => {
      const route = normalizeRoute(getPerfRouteLabel());
      checkoutStartedTotal += 1;
      routeBucket(route).started += 1;
      checkoutStarts.push({ t: Date.now(), route });
      if (checkoutStarts.length > 5_000) checkoutStarts.shift();
    });
    c.on('connectionCheckedOut', () => {
      const started = checkoutStarts.shift();
      const route = started?.route || 'other';
      const ms = started != null ? Date.now() - started.t : 0;
      checkoutSuccessTotal += 1;
      const bucket = routeBucket(route);
      bucket.success += 1;
      if (started != null) {
        checkoutLatency.record(ms);
        bucket.latency.record(ms);
      }
    });
    c.on('connectionCheckOutFailed', (...args: unknown[]) => {
      const started = checkoutStarts.shift();
      const route = started?.route || 'other';
      routeBucket(route).failed += 1;
      checkoutErrors += 1;
      const event = args[0] as { reason?: string } | undefined;
      const reason = String(event?.reason || '');
      if (/timeout/i.test(reason)) checkoutTimeouts += 1;
    });
    listenersAttached = true;
    logger.info('[perf] mongo pool instrumentation attached');
  } catch (err) {
    logger.warn('[perf] mongo pool instrumentation attach failed', { error: (err as Error).message });
  }
}

export function getMongoPoolMetricsSnapshot(): {
  enabled: boolean;
  pool: PoolStatistics | null;
  checkout: ReturnType<LatencyStats['snapshot']> & {
    timeouts: number;
    errors: number;
    started: number;
    success: number;
    /** Best-effort route attribution; FIFO pairing may mis-label under concurrency. */
    byRoute: Array<{
      route: PerfRouteLabel;
      started: number;
      success: number;
      failed: number;
      latency: ReturnType<LatencyStats['snapshot']>;
    }>;
    attributionNote: string;
  };
} {
  if (!isPerfInstrumentationEnabled()) {
    return {
      enabled: false,
      pool: null,
      checkout: {
        count: 0,
        avg: null,
        max: 0,
        p50: null,
        p90: null,
        p95: null,
        p99: null,
        timeouts: 0,
        errors: 0,
        started: 0,
        success: 0,
        byRoute: [],
        attributionNote: 'disabled',
      },
    };
  }
  let pool: PoolStatistics | null = null;
  try {
    pool = getPoolStatistics();
  } catch {
    pool = null;
  }
  return {
    enabled: true,
    pool,
    checkout: {
      ...checkoutLatency.snapshot(),
      timeouts: checkoutTimeouts,
      errors: checkoutErrors,
      started: checkoutStartedTotal,
      success: checkoutSuccessTotal,
      byRoute: [...byRoute.entries()].map(([route, b]) => ({
        route,
        started: b.started,
        success: b.success,
        failed: b.failed,
        latency: b.latency.snapshot(),
      })),
      attributionNote:
        'Route labels from AsyncLocalStorage at CheckOutStarted; latency pairing is FIFO without driver correlation ids.',
    },
  };
}
