import { attachMongoPoolInstrumentation, getMongoPoolMetricsSnapshot, resetMongoPoolMetricsForTests } from './mongo-pool-metrics';
import { runWithPerfRoute } from './perf-request-context';

describe('mongo pool metrics', () => {
  const prev = process.env.PERF_INSTRUMENTATION;

  beforeEach(() => {
    resetMongoPoolMetricsForTests();
    process.env.PERF_INSTRUMENTATION = 'true';
  });

  afterAll(() => {
    if (prev === undefined) delete process.env.PERF_INSTRUMENTATION;
    else process.env.PERF_INSTRUMENTATION = prev;
    resetMongoPoolMetricsForTests();
  });

  function clientHandlers() {
    const handlers: Record<string, Function[]> = {};
    const client = {
      on(event: string, fn: Function) {
        handlers[event] = handlers[event] || [];
        handlers[event].push(fn);
      },
    };
    return { handlers, client };
  }

  it('attaches listeners and records checkout latency', () => {
    const { handlers, client } = clientHandlers();
    attachMongoPoolInstrumentation(client);
    handlers.connectionCheckOutStarted.forEach((fn) => fn());
    handlers.connectionCheckedOut.forEach((fn) => fn());
    const snap = getMongoPoolMetricsSnapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.checkout.count).toBeGreaterThanOrEqual(1);
    expect(snap.checkout.started).toBe(1);
    expect(snap.checkout.success).toBe(1);
  });

  it('counts checkout failures/timeouts', () => {
    const { handlers, client } = clientHandlers();
    attachMongoPoolInstrumentation(client);
    handlers.connectionCheckOutStarted.forEach((fn) => fn());
    handlers.connectionCheckOutFailed.forEach((fn) => fn({ reason: 'timeout' }));
    const snap = getMongoPoolMetricsSnapshot();
    expect(snap.checkout.errors).toBe(1);
    expect(snap.checkout.timeouts).toBe(1);
  });

  it('attributes checkout start to ALS route allowlist', () => {
    const { handlers, client } = clientHandlers();
    attachMongoPoolInstrumentation(client);
    runWithPerfRoute('GET /api/v1/customer/products/search', () => {
      handlers.connectionCheckOutStarted.forEach((fn) => fn());
      handlers.connectionCheckedOut.forEach((fn) => fn());
    });
    const snap = getMongoPoolMetricsSnapshot();
    const row = snap.checkout.byRoute.find((r) => r.route === 'GET /api/v1/customer/products/search');
    expect(row?.started).toBe(1);
    expect(row?.success).toBe(1);
    expect(JSON.stringify(snap)).not.toMatch(/password|token|Bearer|mongodb\+srv/i);
  });

  it('skips attach when disabled', () => {
    process.env.PERF_INSTRUMENTATION = 'false';
    resetMongoPoolMetricsForTests();
    let called = false;
    attachMongoPoolInstrumentation({
      on() {
        called = true;
      },
    });
    expect(called).toBe(false);
    expect(getMongoPoolMetricsSnapshot().enabled).toBe(false);
  });
});
