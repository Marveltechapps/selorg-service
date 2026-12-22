/**
 * Sodakku-only background sync of profit shares (delivered → earned; cancelled /
 * refunded → reversed or reduced). Started by server.ts only for brands with
 * `features.profitShare`; a no-op everywhere else.
 */
import { logger } from '../../utils/logger';
import { isProfitShareEnabledForBrand, syncRecentProfitShares } from './profit-share.service';

const INTERVAL_MS = 5 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

async function runOnce(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const counts = await syncRecentProfitShares();
    if (counts.created || counts.updated || counts.reversed || counts.recovery_due) {
      logger.info('[profit-share] sync', counts);
    }
  } catch (err) {
    logger.warn('[profit-share] sync run failed', { error: (err as Error).message });
  } finally {
    running = false;
  }
}

export function startProfitShareSync(): boolean {
  if (!isProfitShareEnabledForBrand() || timer) return false;
  timer = setInterval(() => void runOnce(), INTERVAL_MS);
  timer.unref?.();
  setTimeout(() => void runOnce(), 30_000).unref?.();
  logger.info('[profit-share] background sync started');
  return true;
}

export function stopProfitShareSync(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
