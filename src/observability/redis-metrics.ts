import { LatencyStats } from './latency-stats';
import { isPerfInstrumentationEnabled } from './perf.config';

const commandLatency = new LatencyStats(2_000);
let hits = 0;
let misses = 0;
let errors = 0;

export function resetRedisMetricsForTests(): void {
  commandLatency.reset();
  hits = 0;
  misses = 0;
  errors = 0;
}

export function recordRedisCommand(
  _command: string,
  durationMs: number,
  outcome: 'hit' | 'miss' | 'ok' | 'error',
): void {
  if (!isPerfInstrumentationEnabled()) return;
  commandLatency.record(durationMs);
  if (outcome === 'hit') hits += 1;
  else if (outcome === 'miss') misses += 1;
  else if (outcome === 'error') errors += 1;
}

export function getRedisMetricsSnapshot(): {
  enabled: boolean;
  hits: number;
  misses: number;
  errors: number;
  hitRatio: number | null;
  latency: ReturnType<LatencyStats['snapshot']>;
} {
  if (!isPerfInstrumentationEnabled()) {
    return {
      enabled: false,
      hits: 0,
      misses: 0,
      errors: 0,
      hitRatio: null,
      latency: { count: 0, avg: null, max: 0, p50: null, p90: null, p95: null, p99: null },
    };
  }
  const denom = hits + misses;
  return {
    enabled: true,
    hits,
    misses,
    errors,
    hitRatio: denom > 0 ? Math.round((hits / denom) * 1000) / 1000 : null,
    latency: commandLatency.snapshot(),
  };
}
