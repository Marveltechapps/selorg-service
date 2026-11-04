import { getRedisMetricsSnapshot, recordRedisCommand, resetRedisMetricsForTests } from './redis-metrics';

describe('redis metrics', () => {
  const prev = process.env.PERF_INSTRUMENTATION;

  beforeEach(() => {
    resetRedisMetricsForTests();
    process.env.PERF_INSTRUMENTATION = 'true';
  });

  afterAll(() => {
    if (prev === undefined) delete process.env.PERF_INSTRUMENTATION;
    else process.env.PERF_INSTRUMENTATION = prev;
    resetRedisMetricsForTests();
  });

  it('tracks hits misses errors and latency', () => {
    recordRedisCommand('get', 5, 'hit');
    recordRedisCommand('get', 8, 'miss');
    recordRedisCommand('get', 20, 'error');
    const snap = getRedisMetricsSnapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.hits).toBe(1);
    expect(snap.misses).toBe(1);
    expect(snap.errors).toBe(1);
    expect(snap.hitRatio).toBe(0.5);
    expect(snap.latency.count).toBe(3);
  });

  it('returns empty when disabled', () => {
    process.env.PERF_INSTRUMENTATION = 'false';
    recordRedisCommand('get', 5, 'hit');
    const snap = getRedisMetricsSnapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.hits).toBe(0);
  });
});
