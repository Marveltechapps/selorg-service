/**
 * Expired-offer sweeper.
 *
 * An open offer is broadcast to every online rider at a darkstore, but nothing
 * guarantees one of them accepts: they may all be mid-delivery, have the app
 * killed, or simply ignore it. Without a sweeper the order sits at
 * `riderStage: 'offered'` forever and the customer waits on an order no one is
 * coming for.
 *
 * Each tick finds offers whose `offerExpiresAt` has passed while still
 * unclaimed, and re-broadcasts them to whoever is online now — riders change
 * between waves, so the second attempt usually reaches a different set.
 */
import { Order } from '../modules/orders/order.model';
import { broadcastOfferToHub, listOnlineRiderIds } from './riderAssignment.notifier';
import { logger } from '../utils/logger';

const SWEEP_INTERVAL_MS = Math.max(
  10_000,
  Number(process.env.RIDER_OFFER_SWEEP_SECONDS || 30) * 1000,
);
const OFFER_TTL_MS = Math.max(
  15_000,
  Number(process.env.RIDER_OFFER_TTL_SECONDS || 60) * 1000,
);
/** Stop re-offering after this many attempts and let ops take over. */
const MAX_OFFER_ROUNDS = Math.max(1, Number(process.env.RIDER_OFFER_MAX_ROUNDS || 10));
const BATCH_LIMIT = 50;

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Online riders at this hub whose vehicle matches this order. */
async function onlineRidersAtHub(hubKey: string, orderKind: 'standard' | 'bulk'): Promise<string[]> {
  return listOnlineRiderIds(orderKind, hubKey);
}

async function sweepOnce(): Promise<void> {
  const now = new Date();
  const stale = (await Order.find({
    pickerId: null,
    riderStage: 'offered',
    isAppReviewDemo: { $ne: true },
    offerExpiresAt: { $ne: null, $lte: now },
  })
    .select('_id orderNumber offerHubKey deliveryAddress deliveryFee etaMinutes items offerRounds deliveryType')
    .limit(BATCH_LIMIT)
    .lean()) as any[];

  if (stale.length === 0) return;

  for (const order of stale) {
    const hubKey = String(order.offerHubKey || '').trim();
    const rounds = Number(order.offerRounds || 0) + 1;

    if (!hubKey || rounds > MAX_OFFER_ROUNDS) {
      // Stop the loop and leave it for manual dispatch rather than re-offering
      // an order nobody will take.
      await Order.updateOne(
        { _id: order._id },
        { $set: { offerExpiresAt: null, offerRounds: rounds } },
      );
      logger.warn('[offer-sweep] giving up on order — needs manual assignment', {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        hubKey: hubKey || null,
        rounds,
      });
      continue;
    }

    const orderKind = order.deliveryType === 'bulk' ? 'bulk' : 'standard';
    const riderIds = await onlineRidersAtHub(hubKey, orderKind);
    if (riderIds.length === 0) {
      // Nobody online: extend the window and try again next tick rather than
      // burning a round.
      const nextExpiry = new Date(Date.now() + OFFER_TTL_MS);
      await Order.updateOne(
        { _id: order._id },
        { $set: { offerExpiresAt: nextExpiry } },
      );
      logger.info('[offer-sweep] expired offer extended — no eligible riders online', {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        hubKey,
        orderKind,
        offerExpiresAt: nextExpiry,
      });
      continue;
    }

    // Re-arm before broadcasting so a slow push cannot cause a double sweep.
    const nextExpiry = new Date(Date.now() + OFFER_TTL_MS);
    await Order.updateOne(
      { _id: order._id },
      { $set: { offerExpiresAt: nextExpiry, offerRounds: rounds } },
    );

    const addr = order.deliveryAddress;
    const result = await broadcastOfferToHub(hubKey, riderIds, String(order._id), {
      orderNum: order.orderNumber,
      pickup: hubKey,
      deliver: [addr?.line1, addr?.line2, addr?.city].filter(Boolean).join(', ') || '',
      payout: order.deliveryFee ?? 0,
      distance: '',
      time: String(order.etaMinutes ?? 30),
      items: Array.isArray(order.items) ? order.items.length : 0,
    });

    logger.info('[offer-sweep] re-offered expired order', {
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      hubKey,
      orderKind,
      round: rounds,
      ridersOnline: riderIds.length,
      devicesPushed: result.pushed,
      offerExpiresAt: nextExpiry,
    });
  }
}

export function startOfferSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    // Skip rather than overlap if a sweep is still in flight.
    if (running) return;
    running = true;
    sweepOnce()
      .catch((err) => logger.error('[offer-sweep] tick failed', { error: (err as Error).message }))
      .finally(() => {
        running = false;
      });
  }, SWEEP_INTERVAL_MS);
  // Never hold the process open for a background sweep.
  timer.unref?.();
  logger.info(`[offer-sweep] started — every ${SWEEP_INTERVAL_MS / 1000}s, offer TTL ${OFFER_TTL_MS / 1000}s`);
}

export function stopOfferSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
