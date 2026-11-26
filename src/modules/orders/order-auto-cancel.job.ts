import { logger } from '../../utils/logger';
import { withJobLock } from '../../utils/job-lock';
import { autoCancelSweepIntervalMs } from './order-auto-cancel.constants';
import { runOrderAutoCancelSweep } from './order-auto-cancel.service';

/**
 * Cancels orders that exceeded the 30m no-engagement or 60m absolute lifetime
 * windows measured from CustomerOrder.createdAt. Runs on the job leader with a
 * Mongo job_lock so duplicate ticks across instances cannot double-process.
 */
const SWEEP_INTERVAL_MS = autoCancelSweepIntervalMs();
const LOCK_TTL_MS = Math.max(SWEEP_INTERVAL_MS * 2, 60_000);

let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  void withJobLock('order-auto-cancel', LOCK_TTL_MS, async () => {
    const result = await runOrderAutoCancelSweep();
    if (result.maxLifetime > 0 || result.noEngagement > 0) {
      logger.info('[order-auto-cancel] sweep complete', result);
    }
  })
    .catch((err) => logger.error('[order-auto-cancel] tick failed', { error: (err as Error).message }))
    .finally(() => {
      running = false;
    });
}

export function startOrderAutoCancelJob(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref?.();
  logger.info(
    `[order-auto-cancel] started — every ${SWEEP_INTERVAL_MS / 1000}s (30m no-engagement / 60m max lifetime from createdAt)`,
  );
}

export function stopOrderAutoCancelJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
