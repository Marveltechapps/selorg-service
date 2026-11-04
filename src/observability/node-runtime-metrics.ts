import { monitorEventLoopDelay, PerformanceObserver, type IntervalHistogram } from 'perf_hooks';
import { isPerfInstrumentationEnabled } from './perf.config';
import { logger } from '../utils/logger';

let delayHistogram: IntervalHistogram | null = null;
let gcObserver: PerformanceObserver | null = null;
let gcCount = 0;
let gcDurationMs = 0;
let lastCpu = process.cpuUsage();
let lastCpuWallMs = Date.now();
let started = false;

export function resetNodeRuntimeMetricsForTests(): void {
  stopNodeRuntimeMetrics();
  gcCount = 0;
  gcDurationMs = 0;
  lastCpu = process.cpuUsage();
  lastCpuWallMs = Date.now();
  started = false;
}

export function startNodeRuntimeMetrics(): void {
  if (!isPerfInstrumentationEnabled() || started) return;
  try {
    delayHistogram = monitorEventLoopDelay({ resolution: 20 });
    delayHistogram.enable();
  } catch (err) {
    logger.warn('[perf] event-loop delay monitor unavailable', { error: (err as Error).message });
    delayHistogram = null;
  }

  try {
    gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        gcCount += 1;
        gcDurationMs += entry.duration;
      }
    });
    // Node may throw if GC perf entries are unsupported on the platform.
    gcObserver.observe({ entryTypes: ['gc'], buffered: false } as PerformanceObserverInit);
  } catch {
    gcObserver = null;
  }

  lastCpu = process.cpuUsage();
  lastCpuWallMs = Date.now();
  started = true;
  logger.info('[perf] node runtime instrumentation started');
}

export function stopNodeRuntimeMetrics(): void {
  try {
    delayHistogram?.disable();
  } catch {
    /* ignore */
  }
  delayHistogram = null;
  try {
    gcObserver?.disconnect();
  } catch {
    /* ignore */
  }
  gcObserver = null;
  started = false;
}

function cpuPercent(): { userMs: number; systemMs: number; approxPercent: number | null } {
  const now = Date.now();
  const usage = process.cpuUsage(lastCpu);
  const wallMs = Math.max(1, now - lastCpuWallMs);
  lastCpu = process.cpuUsage();
  lastCpuWallMs = now;
  const totalCpuMs = (usage.user + usage.system) / 1000;
  const approxPercent = Math.min(100, Math.round((totalCpuMs / wallMs) * 1000) / 10);
  return {
    userMs: Math.round(usage.user / 1000),
    systemMs: Math.round(usage.system / 1000),
    approxPercent,
  };
}

export function getNodeRuntimeMetricsSnapshot(): {
  enabled: boolean;
  uptimeSec: number;
  memory: { rssMb: number; heapUsedMb: number; heapTotalMb: number; externalMb: number };
  cpu: { userMs: number; systemMs: number; approxPercent: number | null };
  eventLoop: { meanMs: number | null; maxMs: number | null; p99Ms: number | null } | null;
  gc: { count: number; durationMs: number } | null;
} {
  const mem = process.memoryUsage();
  const toMb = (n: number) => Math.round((n / (1024 * 1024)) * 100) / 100;
  if (!isPerfInstrumentationEnabled()) {
    return {
      enabled: false,
      uptimeSec: Math.round(process.uptime()),
      memory: {
        rssMb: toMb(mem.rss),
        heapUsedMb: toMb(mem.heapUsed),
        heapTotalMb: toMb(mem.heapTotal),
        externalMb: toMb(mem.external),
      },
      cpu: { userMs: 0, systemMs: 0, approxPercent: null },
      eventLoop: null,
      gc: null,
    };
  }

  let eventLoop: { meanMs: number | null; maxMs: number | null; p99Ms: number | null } | null = null;
  if (delayHistogram) {
    // Values are nanoseconds.
    eventLoop = {
      meanMs: Math.round((delayHistogram.mean / 1e6) * 100) / 100,
      maxMs: Math.round((delayHistogram.max / 1e6) * 100) / 100,
      p99Ms: Math.round((delayHistogram.percentile(99) / 1e6) * 100) / 100,
    };
    delayHistogram.reset();
  }

  return {
    enabled: true,
    uptimeSec: Math.round(process.uptime()),
    memory: {
      rssMb: toMb(mem.rss),
      heapUsedMb: toMb(mem.heapUsed),
      heapTotalMb: toMb(mem.heapTotal),
      externalMb: toMb(mem.external),
    },
    cpu: cpuPercent(),
    eventLoop,
    gc: { count: gcCount, durationMs: Math.round(gcDurationMs * 100) / 100 },
  };
}
