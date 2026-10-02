import { logger } from '../../utils/logger';
import { autoCheckoutStaleAttendance } from './picker.app.service';

/**
 * Closes attendance sessions whose expected punch-out has passed. Runs once at
 * boot so sessions that fell due while the server was down are closed (at their
 * expected punch-out) without waiting a full interval.
 */
const SWEEP_INTERVAL_MS = parseInt(process.env.PICKER_AUTO_CHECKOUT_INTERVAL_MS || '60000', 10);
let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  autoCheckoutStaleAttendance()
    .then((closed) => {
      if (closed > 0) logger.info('[pickerAutoCheckout] closed attendance at expected punch-out', { closed });
    })
    .catch((err) => logger.error('[pickerAutoCheckout] tick failed', { error: (err as Error)?.message }))
    .finally(() => {
      running = false;
    });
}

export function startPickerAutoCheckout(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref?.();
  logger.info(`[pickerAutoCheckout] started — every ${SWEEP_INTERVAL_MS / 1000}s`);
}

export function stopPickerAutoCheckout(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
