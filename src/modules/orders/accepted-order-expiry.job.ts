import { logger } from '../../utils/logger';
import { expireOverdueAcceptedOrders, retryUndeliveredRefunds } from '../orders/rider-delivery-cancel.service';

/**
 * Cancels rider-accepted orders that were not delivered within 2 hours of
 * acceptance. Runs on the job leader, including once at boot, so an order
 * expires while the rider app is closed, backgrounded, or logged out.
 */
const SWEEP_INTERVAL_MS = Math.max(15_000, Number(process.env.ACCEPTED_ORDER_EXPIRY_INTERVAL_MS || 30_000));

let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  expireOverdueAcceptedOrders()
    .then(async (cancelled) => {
      if (cancelled > 0) logger.info('[accepted-order-expiry] cancelled overdue deliveries', { cancelled });
      const retried = await retryUndeliveredRefunds();
      if (retried > 0) logger.info('[accepted-order-expiry] settled pending refunds', { retried });
    })
    .catch((err) => logger.error('[accepted-order-expiry] tick failed', { error: (err as Error).message }))
    .finally(() => {
      running = false;
    });
}

export function startAcceptedOrderExpiry(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref?.();
  logger.info(`[accepted-order-expiry] started — every ${SWEEP_INTERVAL_MS / 1000}s, window 2h from acceptance`);
}

export function stopAcceptedOrderExpiry(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
