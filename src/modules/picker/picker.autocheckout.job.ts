import { logger } from '../../utils/logger';
import { autoCheckoutStaleAttendance } from './picker.app.service';

const SWEEP_INTERVAL_MS = parseInt(process.env.PICKER_AUTO_CHECKOUT_INTERVAL_MS || '300000', 10);
let timer: NodeJS.Timeout | null = null;
let running = false;

export function startPickerAutoCheckout(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    autoCheckoutStaleAttendance()
      .then((closed) => {
        if (closed > 0) logger.info('[pickerAutoCheckout] closed stale attendance', { closed });
      })
      .catch((err) => logger.error('[pickerAutoCheckout] tick failed', { error: (err as Error)?.message }))
      .finally(() => {
        running = false;
      });
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
  logger.info(`[pickerAutoCheckout] started — every ${SWEEP_INTERVAL_MS / 1000}s`);
}

export function stopPickerAutoCheckout(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
