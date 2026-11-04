import { isPerfInstrumentationEnabled, perfSnapshotIntervalMs } from './perf.config';

describe('perf.config', () => {
  it('is disabled by default', () => {
    expect(isPerfInstrumentationEnabled({})).toBe(false);
  });

  it('enables for true/1/yes', () => {
    expect(isPerfInstrumentationEnabled({ PERF_INSTRUMENTATION: 'true' })).toBe(true);
    expect(isPerfInstrumentationEnabled({ PERF_INSTRUMENTATION: '1' })).toBe(true);
    expect(isPerfInstrumentationEnabled({ PERF_INSTRUMENTATION: 'yes' })).toBe(true);
  });

  it('clamps snapshot interval', () => {
    expect(perfSnapshotIntervalMs({ PERF_SNAPSHOT_INTERVAL_MS: '100' })).toBe(30_000);
    expect(perfSnapshotIntervalMs({ PERF_SNAPSHOT_INTERVAL_MS: '60000' })).toBe(60_000);
  });
});
