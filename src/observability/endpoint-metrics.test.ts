import {
  recordEndpointSample,
  resolveTrackedEndpoint,
  getEndpointMetricsSnapshot,
  resetEndpointMetricsForTests,
} from './endpoint-metrics';

describe('endpoint metrics', () => {
  const prev = process.env.PERF_INSTRUMENTATION;

  beforeEach(() => {
    resetEndpointMetricsForTests();
    process.env.PERF_INSTRUMENTATION = 'true';
  });

  afterAll(() => {
    if (prev === undefined) delete process.env.PERF_INSTRUMENTATION;
    else process.env.PERF_INSTRUMENTATION = prev;
    resetEndpointMetricsForTests();
  });

  it('resolves prioritized routes without query strings', () => {
    expect(resolveTrackedEndpoint('GET', '/api/v1/customer/products/search')).toBe(
      'GET /api/v1/customer/products/search',
    );
    expect(resolveTrackedEndpoint('GET', '/api/v1/picker/shared-orders/assignorders')).toBe(
      'GET /api/v1/picker/shared-orders/assignorders',
    );
    expect(resolveTrackedEndpoint('POST', '/api/v1/customer/user/profile')).toBeNull();
  });

  it('records latency and timeout-band when enabled', () => {
    recordEndpointSample('GET /api/v1/customer/user/profile', 120, 200);
    recordEndpointSample('GET /api/v1/customer/user/profile', 16_000, 200);
    const snap = getEndpointMetricsSnapshot();
    expect(snap.enabled).toBe(true);
    const row = snap.endpoints.find((e) => e.route === 'GET /api/v1/customer/user/profile');
    expect(row?.requests).toBe(2);
    expect(row?.timeoutBandCount).toBe(1);
    expect(row?.statuses['200']).toBe(2);
    expect(row?.latency.p50).not.toBeNull();
  });

  it('no-ops when instrumentation disabled', () => {
    process.env.PERF_INSTRUMENTATION = 'false';
    resetEndpointMetricsForTests();
    recordEndpointSample('GET /api/v1/picker/profile', 50, 200);
    expect(getEndpointMetricsSnapshot()).toEqual({ enabled: false, endpoints: [] });
  });
});
