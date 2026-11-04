import { logger } from '../utils/logger';
import { isPerfInstrumentationEnabled, perfSnapshotIntervalMs } from './perf.config';
import { attachMongoPoolInstrumentation, getMongoPoolMetricsSnapshot } from './mongo-pool-metrics';
import { startNodeRuntimeMetrics, getNodeRuntimeMetricsSnapshot, stopNodeRuntimeMetrics } from './node-runtime-metrics';
import { getEndpointMetricsSnapshot } from './endpoint-metrics';
import { getRedisMetricsSnapshot } from './redis-metrics';

export { isPerfInstrumentationEnabled } from './perf.config';
export { endpointPerfMiddleware, resolveTrackedEndpoint, recordEndpointSample, getEndpointMetricsSnapshot } from './endpoint-metrics';
export { recordRedisCommand, getRedisMetricsSnapshot } from './redis-metrics';
export { attachMongoPoolInstrumentation, getMongoPoolMetricsSnapshot } from './mongo-pool-metrics';
export { startNodeRuntimeMetrics, getNodeRuntimeMetricsSnapshot } from './node-runtime-metrics';

let snapshotTimer: ReturnType<typeof setInterval> | null = null;

export function getPerfSnapshot() {
  return {
    enabled: isPerfInstrumentationEnabled(),
    generatedAt: new Date().toISOString(),
    mongo: getMongoPoolMetricsSnapshot(),
    node: getNodeRuntimeMetricsSnapshot(),
    endpoints: getEndpointMetricsSnapshot(),
    redis: getRedisMetricsSnapshot(),
  };
}

/** Start periodic structured snapshots (no secrets / bodies). Safe no-op when disabled. */
export function startPerfInstrumentation(mongoClient?: unknown): void {
  if (!isPerfInstrumentationEnabled()) return;
  try {
    attachMongoPoolInstrumentation(mongoClient);
    startNodeRuntimeMetrics();
    if (!snapshotTimer) {
      const interval = perfSnapshotIntervalMs();
      snapshotTimer = setInterval(() => {
        try {
          const snap = getPerfSnapshot();
          logger.info('[perf] snapshot', {
            mongoUtilization: snap.mongo.pool?.utilization ?? null,
            mongoWaiting: snap.mongo.pool?.waitingRequests ?? null,
            mongoCheckoutP95: snap.mongo.checkout.p95,
            eventLoopP99Ms: snap.node.eventLoop?.p99Ms ?? null,
            cpuApproxPercent: snap.node.cpu.approxPercent,
            rssMb: snap.node.memory.rssMb,
            redisHitRatio: snap.redis.hitRatio,
            endpointCount: snap.endpoints.endpoints.length,
          });
        } catch (err) {
          logger.warn('[perf] snapshot failed', { error: (err as Error).message });
        }
      }, interval);
      snapshotTimer.unref?.();
    }
    logger.info('[perf] instrumentation enabled', { snapshotIntervalMs: perfSnapshotIntervalMs() });
  } catch (err) {
    logger.warn('[perf] failed to start instrumentation', { error: (err as Error).message });
  }
}

export function stopPerfInstrumentation(): void {
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
  stopNodeRuntimeMetrics();
}
