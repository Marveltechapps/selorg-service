import {
  getNodeRuntimeMetricsSnapshot,
  resetNodeRuntimeMetricsForTests,
  startNodeRuntimeMetrics,
  stopNodeRuntimeMetrics,
} from './node-runtime-metrics';

describe('node runtime metrics', () => {
  const prev = process.env.PERF_INSTRUMENTATION;

  beforeEach(() => {
    resetNodeRuntimeMetricsForTests();
  });

  afterAll(() => {
    if (prev === undefined) delete process.env.PERF_INSTRUMENTATION;
    else process.env.PERF_INSTRUMENTATION = prev;
    resetNodeRuntimeMetricsForTests();
  });

  it('starts when enabled and exposes memory/cpu fields', () => {
    process.env.PERF_INSTRUMENTATION = 'true';
    startNodeRuntimeMetrics();
    const snap = getNodeRuntimeMetricsSnapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.memory.rssMb).toBeGreaterThan(0);
    expect(snap.memory.heapUsedMb).toBeGreaterThan(0);
    expect(snap.cpu).toBeDefined();
    stopNodeRuntimeMetrics();
  });

  it('reports enabled=false without starting when disabled', () => {
    process.env.PERF_INSTRUMENTATION = 'false';
    startNodeRuntimeMetrics();
    const snap = getNodeRuntimeMetricsSnapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.eventLoop).toBeNull();
  });
});
