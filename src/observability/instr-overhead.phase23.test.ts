/**
 * Phase 23 — measure endpoint middleware overhead with PERF on vs off (no K6).
 */
import type { Request, Response } from 'express';
import { isPerfInstrumentationEnabled } from './perf.config';
import {
  endpointPerfMiddleware,
  getEndpointMetricsSnapshot,
  resetEndpointMetricsForTests,
} from './endpoint-metrics';

function runOnce(n: number): number {
  const start = process.hrtime.bigint();
  for (let i = 0; i < n; i++) {
    const req = {
      method: 'GET',
      path: '/api/v1/customer/categories',
      originalUrl: '/api/v1/customer/categories',
      baseUrl: '',
      route: undefined,
    } as unknown as Request;
    let finish: (() => void) | undefined;
    const res = {
      statusCode: 200,
      on(ev: string, cb: () => void) {
        if (ev === 'finish') finish = cb;
      },
    } as unknown as Response;
    endpointPerfMiddleware(req, res, () => undefined);
    finish?.();
  }
  return Number(process.hrtime.bigint() - start) / 1e6;
}

describe('Phase 23 instrumentation overhead', () => {
  const prev = process.env.PERF_INSTRUMENTATION;
  const n = 3000;

  afterEach(() => {
    resetEndpointMetricsForTests();
    if (prev === undefined) delete process.env.PERF_INSTRUMENTATION;
    else process.env.PERF_INSTRUMENTATION = prev;
  });

  it('disabled path records nothing and stays cheap', () => {
    process.env.PERF_INSTRUMENTATION = 'false';
    expect(isPerfInstrumentationEnabled()).toBe(false);
    const ms = runOnce(n);
    expect(getEndpointMetricsSnapshot().endpoints).toEqual([]);
    expect(ms).toBeLessThan(500);
  });

  it('enabled path records samples with small absolute cost', () => {
    process.env.PERF_INSTRUMENTATION = 'true';
    expect(isPerfInstrumentationEnabled()).toBe(true);
    const msOffSetup = (() => {
      process.env.PERF_INSTRUMENTATION = 'false';
      resetEndpointMetricsForTests();
      return runOnce(n);
    })();
    process.env.PERF_INSTRUMENTATION = 'true';
    resetEndpointMetricsForTests();
    const msOn = runOnce(n);
    const snap = getEndpointMetricsSnapshot();
    expect(snap.endpoints.length).toBeGreaterThan(0);
    const deltaPerReqUs = ((msOn - msOffSetup) * 1000) / n;
    // Soft bound: instrumentation should not add multi-ms per request in-process.
    expect(deltaPerReqUs).toBeLessThan(200);
    expect(msOn).toBeLessThan(1000);
  });
});
