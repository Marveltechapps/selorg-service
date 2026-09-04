import { DarkStore } from '../store/dark-store.model';
import { getPublishedValue } from '../../services/platformConfig.service';
import { computeDeliveryFee, getDeliveryPricingConfig } from '../../services/deliveryPricing.service';

function num(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function getDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function getEtaConfig() {
  const [avgSpeedKmh, bufferMin, promiseLowerDelta, promiseUpperDelta, minLowerBound] =
    await Promise.all([
      getPublishedValue<number>('delivery.eta.avg_speed_kmh', num(process.env.DELIVERY_ETA_AVG_SPEED_KMH, 30)),
      getPublishedValue<number>('delivery.eta.buffer_minutes', num(process.env.DELIVERY_ETA_BUFFER_MINUTES, 2)),
      getPublishedValue<number>('delivery.eta.promise_lower_delta', num(process.env.DELIVERY_ETA_PROMISE_LOWER_DELTA, 2)),
      getPublishedValue<number>('delivery.eta.promise_upper_delta', num(process.env.DELIVERY_ETA_PROMISE_UPPER_DELTA, 3)),
      getPublishedValue<number>('delivery.eta.min_lower_bound_mins', num(process.env.DELIVERY_ETA_MIN_LOWER_BOUND_MINS, 8)),
    ]);
  return {
    etaAvgSpeedKmh: num(avgSpeedKmh, 30),
    etaBufferMin: num(bufferMin, 2),
    etaPromiseLowerDelta: num(promiseLowerDelta, 2),
    etaPromiseUpperDelta: num(promiseUpperDelta, 3),
    etaMinLowerBound: num(minLowerBound, 8),
  };
}

export async function calculateDeliveryEstimate(
  storeId: string,
  latitude: number,
  longitude: number,
  cartItemCount: number,
) {
  const store = await DarkStore.findById(storeId).lean();
  if (!store) throw { status: 404, message: 'Store not found' };

  const cfg = await getEtaConfig();
  const distanceKm = getDistanceKm(latitude, longitude, store.location.coordinates[1], store.location.coordinates[0]);

  const pickPackTime = store.avgPickPackTime || 5;
  const itemBonus = Math.min(3, Math.floor((cartItemCount || 1) / 5));
  const avgSpeedKmPerMin = cfg.etaAvgSpeedKmh / 60;
  const travelTime = Math.ceil(distanceKm / avgSpeedKmPerMin);

  const totalMinutes = pickPackTime + itemBonus + travelTime + cfg.etaBufferMin;
  const lowerBound = Math.max(cfg.etaMinLowerBound, totalMinutes - cfg.etaPromiseLowerDelta);
  const upperBound = totalMinutes + cfg.etaPromiseUpperDelta;

  return {
    estimatedMinutes: totalMinutes,
    promiseText: `${lowerBound}-${upperBound} mins`,
    breakdown: {
      pickPackTime,
      travelTime,
      bufferTime: cfg.etaBufferMin,
      itemBonus,
      distanceKm: Math.round(distanceKm * 10) / 10,
    },
  };
}

export async function calculateDeliveryFee(
  storeId: string,
  latitude: number,
  longitude: number,
  orderTotal: number,
) {
  const store = (await DarkStore.findById(storeId).lean()) as any;
  if (!store) throw { status: 404, message: 'Store not found' };

  const [cfg, feeConfig] = await Promise.all([
    Promise.all([
      getPublishedValue<number>('delivery.fee.base', num(process.env.DELIVERY_FEE_BASE, 20)),
      getPublishedValue<number>('delivery.fee.distance_per_km', num(process.env.DELIVERY_FEE_PER_KM, 1)),
      getPublishedValue<number>('delivery.fee.min', num(process.env.DELIVERY_FEE_MIN, 20)),
      getPublishedValue<number>('delivery.fee.max', num(process.env.DELIVERY_FEE_MAX, 80)),
      getPublishedValue<number>('delivery.fee.platform_small_order_threshold', num(process.env.DELIVERY_PLATFORM_SMALL_ORDER_THRESHOLD, 99)),
      getPublishedValue<number>('delivery.fee.platform_fee_small_order', num(process.env.DELIVERY_PLATFORM_FEE_SMALL_ORDER, 5)),
    ]),
    getDeliveryPricingConfig(),
  ]);

  const [feeBase, feePerKm, feeMin, feeMax, platformSmallOrderThreshold, platformFeeSmallOrder] = cfg.map((v, i) =>
    num(v, [20, 1, 20, 80, 99, 5][i]),
  );

  const distanceKm = getDistanceKm(latitude, longitude, store.location.coordinates[1], store.location.coordinates[0]);
  const now = new Date();
  const hour = now.getHours();
  const dayOfWeek = now.getDay();

  let surgeMult = 1.0;
  if (hour >= 12 && hour <= 14) surgeMult = 1.5;
  if (hour >= 19 && hour <= 21) surgeMult = 1.8;
  if (hour >= 22 || hour < 6) surgeMult = 1.3;
  if ((dayOfWeek === 5 || dayOfWeek === 6) && hour >= 18 && hour <= 22) {
    surgeMult = Math.max(surgeMult, 2.0);
  }
  const storeLoadMultiplier = store.currentOrderCount && store.currentOrderCount > 50 ? 1.2 : 1.0;

  // Distance/surge model — modelled for future dynamic pricing but NOT what an
  // order is billed with. Kept in `breakdown` only.
  const indicativeDynamicFee = Math.max(
    feeMin,
    Math.min(feeMax, Math.round((feeBase + distanceKm * feePerKm) * surgeMult * storeLoadMultiplier)),
  );

  // Billed amounts must come from the same engine order-create uses
  // (services/deliveryPricing.service.ts), otherwise the cart shows the customer
  // one fee and POST /orders charges another.
  const deliveryFee = computeDeliveryFee(orderTotal, feeConfig);
  const freeDeliveryApplied = orderTotal > 0 && orderTotal >= feeConfig.freeDeliveryThreshold;

  return {
    deliveryFee,
    // Order-create bills `handlingCharge` separately from AppConfig; no additional
    // platform fee is ever charged, so surfacing one here would overstate the bill.
    platformFee: 0,
    totalFee: deliveryFee,
    freeDeliveryApplied,
    freeDeliveryThreshold: feeConfig.freeDeliveryThreshold,
    handlingCharge: feeConfig.handlingCharge,
    surgeMult,
    breakdown: {
      base: feeBase,
      distanceSurcharge: Math.round(distanceKm * feePerKm * 100) / 100,
      surgeMult,
      distanceKm: Math.round(distanceKm * 10) / 10,
      indicativeDynamicFee,
      smallOrderPlatformFee: orderTotal < platformSmallOrderThreshold ? platformFeeSmallOrder : 0,
    },
  };
}
