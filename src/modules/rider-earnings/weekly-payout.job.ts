import { logger } from '../../utils/logger';
import { generateWeeklyRiderPayouts } from './weekly-payout.service';

const INTERVAL_MS = 30 * 60 * 1000;

/** Reserves each active rider's available balance into one payout for the last closed week. */
export function startWeeklyRiderPayouts(): void {
  const run = () => {
    void generateWeeklyRiderPayouts()
      .then((result) => {
        logger.info('scheduled rider payout check finished', { weekKey: result.weekKey, created: result.created, skipped: result.skipped });
      })
      .catch((err) => {
        logger.error('scheduled rider payout check failed', { error: (err as Error).message });
      });
  };
  run();
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
}
