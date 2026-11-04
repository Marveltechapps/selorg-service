/** Compact latency ring buffer for p50/p90/p95/p99 without heavy deps. */
export class LatencyStats {
  private samples: number[] = [];
  private readonly maxSamples: number;
  count = 0;
  sum = 0;
  max = 0;

  constructor(maxSamples = 2_000) {
    this.maxSamples = Math.max(100, maxSamples);
  }

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.count += 1;
    this.sum += ms;
    if (ms > this.max) this.max = ms;
    if (this.samples.length >= this.maxSamples) {
      this.samples[this.count % this.maxSamples] = ms;
    } else {
      this.samples.push(ms);
    }
  }

  reset(): void {
    this.samples = [];
    this.count = 0;
    this.sum = 0;
    this.max = 0;
  }

  snapshot(): {
    count: number;
    avg: number | null;
    max: number;
    p50: number | null;
    p90: number | null;
    p95: number | null;
    p99: number | null;
  } {
    if (!this.samples.length) {
      return { count: this.count, avg: null, max: this.max, p50: null, p90: null, p95: null, p99: null };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const pct = (p: number) => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
      return Math.round(sorted[idx] * 100) / 100;
    };
    return {
      count: this.count,
      avg: Math.round((this.sum / this.count) * 100) / 100,
      max: Math.round(this.max * 100) / 100,
      p50: pct(50),
      p90: pct(90),
      p95: pct(95),
      p99: pct(99),
    };
  }
}
