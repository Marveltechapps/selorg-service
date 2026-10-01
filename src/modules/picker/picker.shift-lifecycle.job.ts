import { logger } from '../../utils/logger';
import { syncShiftLifecycle } from './picker.shift.service';

/**
 * Persists SCHEDULED → ACTIVE → COMPLETED on dated picker slots as their start /
 * end instants pass. API reads compute the same status from server time and
 * reconcile on read, so this sweep only bounds how stale an unread row can get.
 * Runs once at boot to catch up on anything missed while the server was down.
 */
const SWEEP_INTERVAL_MS = parseInt(process.env.PICKER_SHIFT_LIFECYCLE_INTERVAL_MS || '15000', 10);
let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  syncShiftLifecycle()
    .then((changed) => {
      if (changed > 0) logger.info('[pickerShiftLifecycle] slot status updated', { changed });
    })
    .catch((err) => logger.error('[pickerShiftLifecycle] tick failed', { error: (err as Error)?.message }))
    .finally(() => {
      running = false;
    });
}

export function startPickerShiftLifecycle(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref?.();
  logger.info(`[pickerShiftLifecycle] started — every ${SWEEP_INTERVAL_MS / 1000}s`);
}

export function stopPickerShiftLifecycle(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
