/**
 * Phase 22 — opt-in performance instrumentation.
 * Off by default so misconfigured env never breaks startup or production hot paths.
 */
export function isPerfInstrumentationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.PERF_INSTRUMENTATION || '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** Snapshot / health interval for structured perf logs (ms). */
export function perfSnapshotIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PERF_SNAPSHOT_INTERVAL_MS);
  if (!Number.isFinite(n) || n < 5_000) return 30_000;
  return Math.min(n, 300_000);
}
