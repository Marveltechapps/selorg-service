import { LatencyStats } from './latency-stats';

describe('LatencyStats', () => {
  it('returns nulls when empty', () => {
    const s = new LatencyStats();
    expect(s.snapshot().p95).toBeNull();
    expect(s.snapshot().count).toBe(0);
  });

  it('computes percentiles from samples', () => {
    const s = new LatencyStats(100);
    for (let i = 1; i <= 100; i++) s.record(i);
    const snap = s.snapshot();
    expect(snap.count).toBe(100);
    expect(snap.p50).toBeGreaterThan(0);
    expect(snap.p95).toBeGreaterThanOrEqual(snap.p50 as number);
    expect(snap.p99).toBeGreaterThanOrEqual(snap.p95 as number);
  });

  it('ignores invalid samples', () => {
    const s = new LatencyStats();
    s.record(Number.NaN);
    s.record(-1);
    expect(s.snapshot().count).toBe(0);
  });
});
