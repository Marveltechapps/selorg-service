import mongoose from 'mongoose';
import { Order, type IOrder, type RiderCancelReason } from '../orders/order.model';
import { PickerUser, PickerWorkLocation, PickerActionLog, deriveDeliveryMode } from './picker.models';
import { PickerPodPhoto, PickerLocationPing } from './picker.rider.models';
import { AppError } from '../../utils/AppError';
import { pickerConfig } from './picker.config';
import {
  distanceDisplay, durationDisplay, formatAddressLine, haversineKm, hasCoords, maskPhone, dialablePhone,
  orderDisplayNumbers, relativeDateTimeDisplay, hubDayStart, hubDayEnd, parseHubDate,
} from './picker.format';
import { getCashInHand, recordCodCollection } from './picker.cash.service';
import { creditEarnings } from './picker.service';
import { creditTipForDeliveredOrder } from '../rider-earnings/tip.service';
import { storeProofOfDeliveryPhoto } from './picker.upload.service';
import { logger } from '../../utils/logger';
import * as fulfillment from '../orders/fulfillment.service';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { findWorkLocationByHubRef, hubKeyAliases, normalizeRiderHubKey, resolveWarehouseKey } from './picker.hub';
import { maxLifetimeCancelMinutes } from '../orders/order-auto-cancel.constants';
import { dropProximityProblem, pendingReviewForDrop, riderMayTakeHub } from './picker.delivery-proof';
import { notifyOps } from '../admin-inbox/admin-inbox.service';
import { DarkStore } from '../store/dark-store.model';
import { Store } from '../store/store.model';
import { getRiderPosition, emitOrderStatus, emitToHubRiders } from '../../services/realtime.service';
import {
  listOnlineRiderIds,
  notifyRiderAssigned,
  withdrawOffer,
} from '../../services/riderAssignment.notifier';
import { orderFilter } from '../orders/order.repository';
import { geocodeAddress } from '../../services/geocoding.service';
import { deliveryDeadlineFromAcceptance, RIDER_DELIVERY_WINDOW_MS, visibleActiveHoldClause } from '../orders/delivery-window';
import { expireOverdueAcceptedOrders } from '../orders/rider-delivery-cancel.service';
import { getBrand } from '../../config/brand';

/**
 * Standard (single-drop) delivery flow: APIs 26–31 and 45.
 *
 * The rider lifecycle lives on `Order.riderStage`, alongside the customer-facing
 * `Order.status`. Pickup is the point `status` becomes `on-the-way`.
 *
 * If a rider cancels after accepting, the customer order stays live and the
 * offer is rebroadcast to other hub riders (first-accept-wins). Only the
 * 2-hour delivery-window sweeper cancels the customer order.
 */

/** Order states whose parcel is physically ready for a rider to take. */
const OFFERABLE_ORDER_STATUSES = ['confirmed', 'getting-packed'];

/** Rack the picker scanned. Empty until the bag is placed, so riders are not shown a rack early. */
async function resolveDispatchBay(order: { dispatchBay?: string | null }): Promise<string | null> {
  const direct = String(order.dispatchBay || '').trim();
  return direct || null;
}

// ─── Derived per-order values ─────────────────────────────────────────────────

/**
 * Straight-line hub→drop distance. Returns null when either end lacks
 * coordinates; unlike `dispatch.service.calculateDistance` this never falls back
 * to an address hash, because the figure is shown to the rider as a real distance.
 */
function computeDistanceKm(
  hub: { latitude?: number | null; longitude?: number | null } | null,
  address?: { latitude?: number; longitude?: number } | null,
): number | null {
  if (!hub || !hasCoords(hub.latitude, hub.longitude)) return null;
  if (!address || !hasCoords(address.latitude, address.longitude)) return null;
  const km = haversineKm(hub.latitude as number, hub.longitude as number, address.latitude as number, address.longitude as number);
  return Math.round(km * 10) / 10;
}

function computeEtaMinutes(distanceKm: number | null): number | null {
  if (distanceKm == null) return null;
  return Math.max(1, Math.round(distanceKm * pickerConfig.minutesPerKm + pickerConfig.minutesPerStopBuffer));
}

/**
 * Rider payout: a flat base plus a per-km component, using the same constants the
 * admin dispatch view already estimates with, so the two agree.
 */
export function computeRiderPayout(distanceKm: number | null): { total: number; base: number; distance: number } {
  const base = pickerConfig.payoutBase;
  const distance = Math.round((distanceKm ?? 0) * pickerConfig.payoutPerKm);
  return { total: base + distance, base, distance };
}

/** `cod` when money is still owed at the door, otherwise `prepaid`. */
function paymentModeOf(order: Pick<IOrder, 'paymentStatus' | 'paymentMethod'>): 'cod' | 'prepaid' {
  if (order.paymentStatus === 'paid') return 'prepaid';
  const methodType = order.paymentMethod?.methodType;
  return order.paymentStatus === 'cod_pending' || methodType === 'cash' ? 'cod' : 'prepaid';
}

function codAmountOf(order: Pick<IOrder, 'paymentStatus' | 'paymentMethod' | 'totalBill' | 'onlineAmountDue'>): number | null {
  if (paymentModeOf(order) !== 'cod') return null;
  // `onlineAmountDue` is already settled online; the rider collects the remainder.
  const due = Math.round((order.totalBill || 0) - (order.onlineAmountDue || 0));
  return Math.max(0, due);
}

/** `"SG-2048-A"` — the bag label `BagScreen` renders. */
function bagCodeFor(order: { orderNumber?: string; bagCode?: string }): string {
  if (order.bagCode) return order.bagCode;
  const { raw } = orderDisplayNumbers(order.orderNumber);
  return `SG-${raw}-A`;
}

function latLngPair(latitude?: number | null, longitude?: number | null): { latitude: number; longitude: number } | null {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { latitude: lat, longitude: lng };
}

/** GeoJSON positions are stored as [longitude, latitude]. */
function latLngFromGeo(coordinates?: number[] | null): { latitude: number; longitude: number } | null {
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  return latLngPair(coordinates[1], coordinates[0]);
}

function isHexObjectId(value: unknown): boolean {
  return /^[a-fA-F0-9]{24}$/.test(String(value || ''));
}
function pointFromRecord(record?: {
  latitude?: number | null;
  longitude?: number | null;
  coordinates?: { latitude?: number | null; longitude?: number | null } | null;
  location?: { coordinates?: number[] | null; latitude?: number | null; longitude?: number | null } | null;
  geo?: { coordinates?: number[] | null } | null;
} | null): { latitude: number; longitude: number } | null {
  if (!record) return null;
  return latLngPair(record.coordinates?.latitude, record.coordinates?.longitude)
    || latLngFromGeo(record.geo?.coordinates)
    || latLngFromGeo(record.location?.coordinates)
    || latLngPair(record.latitude, record.longitude)
    || latLngPair(record.location?.latitude, record.location?.longitude);
}

function addressLatLng(address?: {
  latitude?: number | string | null;
  longitude?: number | string | null;
  lat?: number | string | null;
  lng?: number | string | null;
  location?: { coordinates?: number[] | null } | null;
  coordinates?: number[] | null;
} | null): { latitude: number; longitude: number } | null {
  if (!address) return null;
  return latLngPair(address.latitude as number | null, address.longitude as number | null)
    || latLngPair(address.lat as number | null, address.lng as number | null)
    || latLngFromGeo(address.location?.coordinates)
    || latLngFromGeo(address.coordinates);
}

const geoCache = new Map<string, { latitude: number; longitude: number } | null>();

/** Pin a place from stored coordinates, or geocode the label once and cache it. */
async function ensureLatLng(
  label: string,
  coords: { latitude: number; longitude: number } | null,
): Promise<{ latitude: number; longitude: number } | null> {
  if (coords) return coords;
  const key = label.trim().toLowerCase();
  if (key.length < 8 || key === getBrand().operations.darkstoreName.toLowerCase()) return null;
  if (geoCache.has(key)) return geoCache.get(key) ?? null;
  const geo = await geocodeAddress(label);
  const pair = geo ? latLngPair(geo.latitude, geo.longitude) : null;
  if (pair) geoCache.set(key, pair);
  return pair;
}

async function resolveHubForOrder(order: { offerHubKey?: string | null; storeId?: unknown }): Promise<{
  key: string | null; name: string; address: string | null; latitude: number | null; longitude: number | null;
}> {
  const fallback = { key: null, name: getBrand().operations.darkstoreName, address: null, latitude: null, longitude: null };
  const key = String(order.offerHubKey || '').trim();

  if (key) {
    const hub = await findWorkLocationByHubRef(key);
    const coords = pointFromRecord(hub);
    const hubKey = (await resolveWarehouseKey(hub?.warehouseKey || key, { fallbackToDefault: false })) || hub?.warehouseKey || key;
    if (hub && coords) {
      return { key: hubKey, name: hub.name || hubKey, address: hub.address || null, ...coords };
    }
    if (hub) {
      const pin = await ensureLatLng([hub.name, hub.address].filter(Boolean).join(', '), null);
      if (pin) {
        return { key: hubKey, name: hub.name || hubKey, address: hub.address || null, ...pin };
      }
    }
  }

  const storeFilters: Record<string, unknown>[] = [];
  if (order.storeId && mongoose.isValidObjectId(String(order.storeId))) storeFilters.push({ _id: order.storeId });
  if (key && mongoose.isValidObjectId(key)) storeFilters.push({ _id: key });
  if (key) storeFilters.push({ code: key });
  if (storeFilters.length === 0) return fallback;

  const store = (await DarkStore.findOne({ $or: storeFilters })
    .select('name code address location latitude longitude')
    .lean()) as any;
  const coords = pointFromRecord(store);
  const address = [store?.address?.line1, store?.address?.city, store?.address?.pincode].filter(Boolean).join(', ') || null;
  if (store && coords) {
    return { key: store.code || key || null, name: store.name || fallback.name, address, ...coords };
  }
  const pin = await ensureLatLng([store?.name, address].filter(Boolean).join(', ') || address || '', null);
  if (store && pin) {
    return { key: store.code || key || null, name: store.name || fallback.name, address, ...pin };
  }

  const legacy = (await Store.findOne({ $or: storeFilters })
    .select('name code address latitude longitude')
    .lean()) as { name?: string; code?: string; address?: string; latitude?: number; longitude?: number } | null;
  const legacyCoords = pointFromRecord(legacy);
  const legacyAddress = typeof legacy?.address === 'string' ? legacy.address : null;
  if (legacy && legacyCoords) {
    return { key: legacy.code || key || null, name: legacy.name || fallback.name, address: legacyAddress, ...legacyCoords };
  }
  const legacyPin = await ensureLatLng([legacy?.name, legacyAddress].filter(Boolean).join(', '), null);
  if (!legacy || !legacyPin) return fallback;
  return { key: legacy.code || key || null, name: legacy.name || fallback.name, address: legacyAddress, ...legacyPin };
}

// ─── Available orders (API 26) ────────────────────────────────────────────────

export interface AvailableOrderDto {
  id: string;
  num: string;
  raw: string;
  payout: number;
  pickup: string;
  bay: string | null;
  deliver: string;
  distanceKm: number | null;
  distance: string | null;
  /** Rider → pickup hub, from the rider's last GPS ping. Null when unknown. */
  pickupDistanceKm: number | null;
  pickupDistance: string | null;
  /** Drop coordinates, so the rider's map can pin instantly without a detail fetch. */
  deliverLatitude: number | null;
  deliverLongitude: number | null;
  /** Store coordinates for the pickup leg of the rider map. */
  pickupLatitude: number | null;
  pickupLongitude: number | null;
  etaMinutes: number | null;
  time: string | null;
  items: number;
  priority: boolean;
  paymentMode: 'cod' | 'prepaid';
  codAmount: number | null;
  assignedToMe: boolean;
  riderStage: string;
  expiresAt: string | null;
  /** When the customer placed the order — shown on the rider's Accept screen. */
  placedAt: string | null;
  /** When this rider accepted. Null on an open offer. */
  acceptedAt: string | null;
  /** Acceptance + 2 hours. Null on an open offer. */
  deliveryDeadlineAt: string | null;
}

async function toAvailableOrderDto(
  order: any,
  pickerId: string,
  hub: { name: string; address?: string | null; latitude: number | null; longitude: number | null },
  riderPos: { lat: number; lng: number } | null = null,
): Promise<AvailableOrderDto> {
  const { num, raw } = orderDisplayNumbers(order.orderNumber, String(order._id));
  const pickupPin = await ensureLatLng(
    [hub.name, hub.address].filter(Boolean).join(', '),
    latLngPair(hub.latitude, hub.longitude),
  );
  const dropPin = await ensureLatLng(
    formatAddressLine(order.deliveryAddress),
    addressLatLng(order.deliveryAddress),
  );
  // Fall back to computing from hub/drop coordinates exactly like `getOrderDetail`
  // and `acceptOrder` do. Reading only the persisted field meant an order that had
  // not been accepted yet showed a blank distance and the bare base payout, then
  // jumped (e.g. blank/₹25 → 10.0 km/₹105) the moment the rider accepted it.
  const distanceKm = order.distanceKm ?? computeDistanceKm(pickupPin, dropPin);
  const etaMinutes = order.etaMinutes ?? computeEtaMinutes(distanceKm);
  // Leg 1 of the offer card: how far the rider is from the pickup hub right now.
  const pickupDistanceKm = computeDistanceKm(pickupPin, riderPos ? { latitude: riderPos.lat, longitude: riderPos.lng } : null);
  const bay = await resolveDispatchBay(order);

  return {
    id: String(order._id),
    num,
    raw,
    payout: order.isAppReviewDemo ? 0 : Math.round(order.riderPayout || computeRiderPayout(distanceKm).total),
    pickup: hub.name,
    bay,
    deliver: formatAddressLine(order.deliveryAddress),
    distanceKm,
    distance: distanceDisplay(distanceKm),
    pickupDistanceKm,
    pickupDistance: distanceDisplay(pickupDistanceKm),
    deliverLatitude: dropPin?.latitude ?? null,
    deliverLongitude: dropPin?.longitude ?? null,
    pickupLatitude: pickupPin?.latitude ?? null,
    pickupLongitude: pickupPin?.longitude ?? null,
    etaMinutes,
    time: durationDisplay(etaMinutes),
    items: Array.isArray(order.items) ? order.items.length : 0,
    priority: Boolean(order.isPriority),
    paymentMode: paymentModeOf(order),
    codAmount: codAmountOf(order),
    assignedToMe: String(order.pickerId || '') === pickerId,
    riderStage: order.riderStage || 'offered',
    expiresAt: order.offerExpiresAt ? new Date(order.offerExpiresAt).toISOString() : null,
    placedAt: order.placedAt
      ? new Date(order.placedAt).toISOString()
      : order.createdAt
        ? new Date(order.createdAt).toISOString()
        : null,
    ...riderWindowFields(order),
  };
}

/** Acceptance clock and the 2-hour delivery deadline, for holds only. */
function riderWindowFields(order: {
  riderStage?: string | null;
  acceptedAt?: Date | string | null;
  assignedAt?: Date | string | null;
  deliveryDeadlineAt?: Date | string | null;
}): { acceptedAt: string | null; deliveryDeadlineAt: string | null } {
  const stage = String(order.riderStage || '');
  if (!['accepted', 'at_store', 'picked_up', 'delivered', 'cancelled'].includes(stage)) {
    return { acceptedAt: null, deliveryDeadlineAt: null };
  }
  const accepted = order.acceptedAt
    ? new Date(order.acceptedAt)
    : order.assignedAt
      ? new Date(order.assignedAt)
      : null;
  if (!accepted || Number.isNaN(accepted.getTime())) {
    return { acceptedAt: null, deliveryDeadlineAt: null };
  }
  const deadline = order.deliveryDeadlineAt
    ? new Date(order.deliveryDeadlineAt)
    : new Date(accepted.getTime() + RIDER_DELIVERY_WINDOW_MS);
  return {
    acceptedAt: accepted.toISOString(),
    deliveryDeadlineAt: Number.isNaN(deadline.getTime()) ? null : deadline.toISOString(),
  };
}

/**
 * The rider's Live Orders feed: unclaimed offers at their hub plus their own
 * in-progress order, so the screen renders both sections from one call.
 *
 * Orders with no `offerHubKey` are included because hub tagging is applied by the
 * admin dispatch pipeline and legacy/untagged orders would otherwise be
 * invisible to every rider. Orders tagged for a *different* hub are excluded.
 */
function riderHubClause(hubKey: string, aliases: string[] = []): Record<string, unknown> {
  const hub = String(hubKey || '').trim() || DEFAULT_HUB_KEY;
  const keys = [...new Set([hub, ...aliases.map((a) => String(a || '').trim()).filter(Boolean)])];
  const clause: Record<string, unknown>[] = keys.map((k) => ({ offerHubKey: k }));
  if (keys.includes(DEFAULT_HUB_KEY)) {
    clause.push({ offerHubKey: null }, { offerHubKey: { $exists: false } });
  }
  return { $or: clause };
}

/**
 * The single definition of "an offer this rider may accept right now".
 *
 * An offer is listed only when this rider can accept it: their hub, and not expired.
 */
/** Bike, scooty and cycle take single orders. Auto takes bulk orders. The vehicle wins over a stored mode. */
function riderOrderKind(user: { vehicleType?: string | null; deliveryMode?: string | null } | null): 'standard' | 'bulk' {
  if (user?.vehicleType) return deriveDeliveryMode(user.vehicleType);
  return user?.deliveryMode === 'bulk' ? 'bulk' : 'standard';
}

export function availableOrdersFilter(
  riderHubKey: string,
  deliveryMode: string | null | undefined,
  hubAliases: string[] = [],
  options?: { appReview?: 'only' | 'exclude' },
): Record<string, unknown> {
  // Hide orders already past the absolute max lifetime (auto-cancel will claim them).
  const maxLifetimeCreatedAfter = new Date(Date.now() - maxLifetimeCancelMinutes() * 60_000);
  const reviewOnly = options?.appReview === 'only';
  return {
    pickerId: null,
    riderStage: 'offered',
    status: { $in: OFFERABLE_ORDER_STATUSES },
    deliveryType: deliveryMode === 'bulk' ? 'bulk' : 'standard',
    isAppReviewDemo: reviewOnly ? true : { $ne: true },
    ...(reviewOnly ? {} : { createdAt: { $gt: maxLifetimeCreatedAfter } }),
    // Hub match only — do not hide on offerExpiresAt. TTL drives sweeper
    // rebroadcast cadence; once a picker has opened the hub offer, every
    // eligible online rider should keep seeing it until first-accept-wins.
    $and: [riderHubClause(riderHubKey, hubAliases)],
  };
}

/** Auth-preloaded fields safe to reuse for offer listing (no auth bypass). */
export type RiderListPreload = {
  isOnline: boolean;
  currentLocationId?: string | null;
  deliveryMode?: string | null;
  vehicleType?: string | null;
  isAppReviewDemo?: boolean;
};

/** Extra offer-list counts used only for diagnostic logging (DEBUG_RIDER_OFFERS=true). */
export function isDebugRiderOffersEnabled(): boolean {
  return String(process.env.DEBUG_RIDER_OFFERS || '').toLowerCase() === 'true';
}

export async function listAvailableOrders(
  pickerId: string,
  params: { scope: 'available' | 'mine' | 'all'; page: number; limit: number },
  preloaded?: RiderListPreload | null,
): Promise<{ orders: AvailableOrderDto[]; total: number; page: number; limit: number; totalPages: number }> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const canReuse =
    Boolean(preloaded) &&
    typeof preloaded!.isOnline === 'boolean' &&
    (preloaded!.deliveryMode === 'standard' || preloaded!.deliveryMode === 'bulk' || preloaded!.deliveryMode == null);
  const user = canReuse
    ? {
        isOnline: preloaded!.isOnline,
        currentLocationId: preloaded!.currentLocationId ?? null,
        deliveryMode: preloaded!.deliveryMode ?? 'standard',
        vehicleType: preloaded!.vehicleType ?? null,
        isAppReviewDemo: preloaded!.isAppReviewDemo === true,
      }
    : ((await PickerUser.findById(pickerId)
        .select('isOnline currentLocationId deliveryMode vehicleType isAppReviewDemo')
        .lean()) as any);
  if (!user) throw AppError.notFound('Picker');

  // ObjectId / orphan hub refs must resolve to the same warehouseKey CustomerOrder.offerHubKey uses.
  const riderHubKey = await normalizeRiderHubKey(pickerId, user.currentLocationId);
  // Include Store ObjectId + code aliases so orders tagged as either form still list.
  const riderHubAliases = await hubKeyAliases(riderHubKey);

  if (!user.isOnline && params.scope === 'available') {
    throw new AppError('Go online to see available orders.', 403, 'RIDER_OFFLINE');
  }
  if (!user.isOnline && params.scope === 'all') {
    logger.info('[rider-orders] scope=all demoted to mine because rider is offline', {
      pickerId,
      currentLocationId: user.currentLocationId || null,
      riderHubKey,
      deliveryMode: user.deliveryMode || null,
    });
    params = { ...params, scope: 'mine' };
  }

  // Drop week-old holds before the list is built. The job does the same while the app is closed.
  await expireOverdueAcceptedOrders({ pickerId, limit: 20 });

  const reviewOnly = (user as { isAppReviewDemo?: boolean }).isAppReviewDemo === true
    || preloaded?.isAppReviewDemo === true;
  const reviewClause = reviewOnly ? { isAppReviewDemo: true } : { isAppReviewDemo: { $ne: true } };
  const mineFilter = {
    pickerId: userId,
    riderStage: { $in: ['offered', 'accepted', 'at_store', 'picked_up'] },
    ...reviewClause,
    ...visibleActiveHoldClause(new Date()),
  };
  const availableFilter = availableOrdersFilter(
    riderHubKey,
    riderOrderKind(user),
    riderHubAliases,
    { appReview: reviewOnly ? 'only' : 'exclude' },
  );

  let query: Record<string, unknown>;
  if (params.scope === 'mine') query = mineFilter;
  else if (params.scope === 'available') query = availableFilter;
  else query = { $or: [mineFilter, availableFilter] };

  const skip = (params.page - 1) * params.limit;
  const debugOffers = isDebugRiderOffersEnabled();
  // Overlap Redis rider GPS with the order page query — position is independent of Mongo.
  const riderPosPromise = getRiderPosition(pickerId);
  // Phase 26 A1: one aggregate $facet preserves find+count semantics (total ignores skip/limit).
  const pageAggPromise = Order.aggregate([
    { $match: query },
    {
      $facet: {
        rows: [
          // Own orders first so the active card is never paged out of view.
          { $sort: { pickerId: -1, isPriority: -1, createdAt: 1 } },
          { $skip: skip },
          { $limit: params.limit },
        ],
        meta: [{ $count: 'total' }],
      },
    },
  ]);
  const [facetRows, offeredAtHub, offeredAny] = await Promise.all([
    pageAggPromise,
    debugOffers ? Order.countDocuments(availableFilter) : Promise.resolve(null as number | null),
    debugOffers
      ? Order.countDocuments({
          pickerId: null,
          riderStage: 'offered',
          status: { $in: OFFERABLE_ORDER_STATUSES },
        })
      : Promise.resolve(null as number | null),
  ]);
  const facet = (facetRows as Array<{ rows?: unknown[]; meta?: Array<{ total?: number }> }>)[0] || {};
  const rows = (facet.rows || []) as unknown[];
  const total = Number(facet.meta?.[0]?.total || 0);

  // Hot-path list logging is opt-in (debug / explicit) to avoid per-poll log amplification under load.
  if (debugOffers || String(process.env.LOG_RIDER_ORDER_LIST || '').toLowerCase() === 'true') {
    logger.info('[rider-orders] listAvailableOrders', {
      pickerId,
      scope: params.scope,
      isOnline: Boolean(user.isOnline),
      currentLocationId: user.currentLocationId || null,
      riderHubKey,
      deliveryMode: user.deliveryMode || null,
      hubClause: riderHubClause(riderHubKey, riderHubAliases),
      returned: rows.length,
      total,
      ...(debugOffers
        ? {
            offeredMatchingRiderFilters: offeredAtHub,
            offeredAnyHubOrType: offeredAny,
          }
        : {}),
    });
  }

  const hubKeys = Array.from(new Set((rows as any[]).map((o) => o.offerHubKey).filter(Boolean)));
  // `coordinates` is selected so the DTO can compute distance/payout for offers
  // that have not been accepted yet (nothing persists `distanceKm` before accept).
  const hubs = (await PickerWorkLocation.find({ warehouseKey: { $in: hubKeys } })
    .select('warehouseKey name address coordinates geo')
    .lean()) as Array<{ warehouseKey: string; name: string; address?: string | null; coordinates?: { latitude?: number; longitude?: number }; geo?: { coordinates?: number[] } }>;
  const hubByKey = new Map(hubs.map((h) => [h.warehouseKey, h]));
  const storeIds = (rows as any[])
    .map((order) => order.storeId)
    .filter((id) => id && mongoose.isValidObjectId(String(id)));
  // Phase 26 A2: skip DarkStore when every page hub already supplies name + address + coords
  // and no order needs storeId lookup. Any gap keeps the previous DarkStore fallback.
  const hubsFullyEnriched =
    hubKeys.length === 0 ||
    hubKeys.every((key) => {
      const hub = hubByKey.get(String(key));
      if (!hub?.name) return false;
      if (hub.address == null || String(hub.address).trim() === '') return false;
      return Boolean(pointFromRecord(hub));
    });
  const needDarkStore = storeIds.length > 0 || (hubKeys.length > 0 && !hubsFullyEnriched);
  const hubObjectIds = hubKeys.filter((key) => isHexObjectId(key));
  const darkStores = needDarkStore
    ? ((await DarkStore.find({
        $or: [
          ...(storeIds.length ? [{ _id: { $in: storeIds } }] : []),
          ...(hubKeys.length ? [{ code: { $in: hubKeys } }] : []),
          ...(hubObjectIds.length ? [{ _id: { $in: hubObjectIds } }] : []),
        ],
      })
        .select('name code address location latitude longitude')
        .lean()) as any[])
    : [];
  const storeById = new Map(darkStores.map((store) => [String(store._id), store]));
  const storeByCode = new Map(darkStores.map((store) => [String(store.code), store]));
  const unresolvedKeys = hubKeys.filter((key) => {
    if (pointFromRecord(hubByKey.get(String(key)))) return false;
    if (pointFromRecord(storeByCode.get(String(key)))) return false;
    if (isHexObjectId(key) && pointFromRecord(storeById.get(String(key)))) return false;
    return true;
  });
  const unresolvedStoreIds = storeIds.map(String).filter((id) => !pointFromRecord(storeById.get(id)));
  const legacyByCode = new Map<string, any>();
  const legacyById = new Map<string, any>();
  const legacyOr: Record<string, unknown>[] = [];
  if (unresolvedKeys.length) legacyOr.push({ code: { $in: unresolvedKeys.map(String) } });
  const legacyIds = Array.from(new Set([
    ...unresolvedStoreIds,
    ...unresolvedKeys.map(String).filter((key) => isHexObjectId(key)),
  ]));
  if (legacyIds.length) legacyOr.push({ _id: { $in: legacyIds } });
  if (legacyOr.length) {
    const legacyStores = (await Store.find({ $or: legacyOr })
      .select('name code address latitude longitude')
      .lean()) as Array<{ _id?: unknown; code?: string }>;
    for (const row of legacyStores) {
      if (row.code) legacyByCode.set(String(row.code), row);
      legacyById.set(String(row._id), row);
    }
  }
  const FALLBACK_HUB = { name: getBrand().operations.darkstoreName, latitude: null as number | null, longitude: null as number | null };

  // One lookup for the whole page — every card measures from the same position.
  const riderPos = await riderPosPromise;

  const orders = await Promise.all(
    (rows as any[]).map((order) => {
      const hub = hubByKey.get(order.offerHubKey);
      const store = storeById.get(String(order.storeId || ''))
        || storeByCode.get(String(order.offerHubKey || ''))
        || legacyById.get(String(order.storeId || ''))
        || legacyByCode.get(String(order.offerHubKey || ''))
        || (isHexObjectId(order.offerHubKey) ? legacyById.get(String(order.offerHubKey)) : undefined);
      const coords = pointFromRecord(hub) || pointFromRecord(store);
      const storeAddress = typeof store?.address === 'string'
        ? store.address
        : [store?.address?.line1, store?.address?.city, store?.address?.pincode].filter(Boolean).join(', ') || null;
      return toAvailableOrderDto(
        order,
        pickerId,
        {
          name: hub?.name || store?.name || FALLBACK_HUB.name,
          address: hub?.address || storeAddress,
          latitude: coords?.latitude ?? null,
          longitude: coords?.longitude ?? null,
        },
        riderPos,
      );
    }),
  );

  return { orders, total, page: params.page, limit: params.limit, totalPages: Math.max(1, Math.ceil(total / params.limit)) };
}

// ─── Order detail / bag manifest (API 27) ─────────────────────────────────────

/**
 * Loads an order the caller is entitled to see: their own, or one still on offer.
 * Anything else is a 403 rather than a 404, so a rider cannot enumerate order ids.
 */
async function loadOrderForRider(orderId: string, pickerId: string, opts: { mustOwn?: boolean } = {}): Promise<any> {
  const order = await Order.findById(orderId);
  if (!order) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  const rider = (await PickerUser.findById(pickerId).select('isAppReviewDemo').lean()) as { isAppReviewDemo?: boolean } | null;
  if ((order.isAppReviewDemo === true) !== (rider?.isAppReviewDemo === true)) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }

  const isMine = String(order.pickerId || '') === pickerId;
  if (opts.mustOwn && !isMine) {
    throw new AppError('This order is not assigned to you.', 403, 'NOT_ASSIGNED_TO_RIDER');
  }
  if (!isMine && order.pickerId) {
    throw new AppError('This order is not assigned to you.', 403, 'NOT_ASSIGNED_TO_RIDER');
  }
  return order;
}

function offerIsOpen(order: { pickerId?: unknown; riderStage?: string | null; status?: string; offerExpiresAt?: Date | null }): boolean {
  if (order.pickerId) return false;
  if ((order.riderStage || 'offered') !== 'offered') return false;
  if (!OFFERABLE_ORDER_STATUSES.includes(String(order.status || ''))) return false;
  // offerExpiresAt only paces sweeper rebroadcasts — first-accept-wins stays open.
  return true;
}

async function assertRiderCanTakeHub(
  pickerId: string,
  currentLocationId: string | null | undefined,
  offerHubKey: string | null | undefined,
): Promise<void> {
  const riderHub = await normalizeRiderHubKey(pickerId, currentLocationId);
  const raw = String(offerHubKey || '').trim();
  const offerHub = raw
    ? (await resolveWarehouseKey(raw, { fallbackToDefault: false })) || raw
    : '';
  if (!riderMayTakeHub(riderHub, offerHub || null, DEFAULT_HUB_KEY)) {
    throw new AppError('This order belongs to another hub.', 403, 'WRONG_HUB');
  }
}

/**
 * Proof is a photo plus the rider's GPS. The delivery code is not shown to the
 * customer, so it is not accepted as proof.
 */
export async function assertRiderAtDeliveryDrop(
  location: { latitude?: number; longitude?: number } | null | undefined,
  drop: { latitude?: number | null; longitude?: number | null } | null | undefined,
  label?: string | null,
): Promise<{ pendingReview: boolean; reason: string }> {
  const known = drop && hasCoords(drop.latitude, drop.longitude)
    ? { latitude: Number(drop.latitude), longitude: Number(drop.longitude) }
    : null;
  const pin = await ensureLatLng(String(label || ''), known);
  const problem = dropProximityProblem(location, pin);
  if (problem?.code === 'LOCATION_REQUIRED') {
    throw new AppError(problem.message, problem.status, problem.code);
  }
  return pendingReviewForDrop(problem);
}

function deliveryProofFields(
  review: { pendingReview: boolean; reason: string },
  location: { latitude?: number; longitude?: number } | null | undefined,
  checkedAt: Date,
) {
  return {
    status: review.pendingReview ? 'pending_review' : 'confirmed',
    reason: review.reason,
    latitude: location?.latitude,
    longitude: location?.longitude,
    checkedAt,
  };
}

export function alertDeliveryReview(order: { _id: unknown; orderNumber?: string; offerHubKey?: string | null }, reason: string): void {
  void notifyOps({
    eventType: 'DELIVERY_PENDING_REVIEW',
    sourceService: 'picker',
    entityId: String(order._id),
    entityType: 'order',
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    storeId: order.offerHubKey || undefined,
    status: 'pending_review',
    title: 'Delivery needs a supervisor check',
    message: reason,
    metadata: { reason },
    idempotencyKey: `delivery-review:${String(order._id)}`,
  });
}

export function alertCodLedgerFailure(order: { _id: unknown; orderNumber?: string; offerHubKey?: string | null }, amount: number, error: string): void {
  void notifyOps({
    eventType: 'COD_LEDGER_FAILED',
    sourceService: 'picker',
    entityId: String(order._id),
    entityType: 'order',
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    storeId: order.offerHubKey || undefined,
    amount,
    status: 'ledger_failed',
    title: 'COD cash was not recorded',
    message: `Order ${order.orderNumber || order._id} was delivered, but ₹${amount} did not reach the cash ledger. ${error}`,
    idempotencyKey: `cod-ledger:${String(order._id)}`,
  });
}

function proofLocationNote(prefix: string, location?: { latitude?: number; longitude?: number } | null): string {
  if (!location || !hasCoords(location.latitude, location.longitude)) return prefix;
  return `${prefix} (${Number(location.latitude).toFixed(5)}, ${Number(location.longitude).toFixed(5)})`;
}

export async function getOrderDetail(orderId: string, pickerId: string) {
  const order = await loadOrderForRider(orderId, pickerId);
  const isMine = String(order.pickerId || '') === pickerId;
  if (!isMine) {
    if (!offerIsOpen(order)) {
      throw new AppError('This offer is no longer available.', 403, 'OFFER_CLOSED');
    }
    const viewer = (await PickerUser.findById(pickerId).select('currentLocationId workforceRole').lean()) as
      | { currentLocationId?: string | null; workforceRole?: string | null }
      | null;
    if (viewer?.workforceRole === 'picker') {
      throw new AppError('This account cannot take deliveries.', 403, 'ROLE_MISMATCH');
    }
    await assertRiderCanTakeHub(pickerId, viewer?.currentLocationId, order.offerHubKey);
  }
  const hub = await resolveHubForOrder(order);
  const dropPin = await ensureLatLng(
    formatAddressLine(order.deliveryAddress),
    addressLatLng(order.deliveryAddress),
  );
  if (dropPin && !addressLatLng(order.deliveryAddress)) {
    void Order.updateOne(
      { _id: order._id },
      { $set: { 'deliveryAddress.latitude': dropPin.latitude, 'deliveryAddress.longitude': dropPin.longitude } },
    );
  }

  const distanceKm = order.distanceKm ?? computeDistanceKm(latLngPair(hub.latitude, hub.longitude), dropPin);
  const etaMinutes = order.etaMinutes ?? computeEtaMinutes(distanceKm);
  // The offers screen restores a card from this endpoint after a cold start or
  // a resume, so it must carry the same pickup leg the list does.
  const riderPos = await getRiderPosition(pickerId);
  const pickupDistanceKm = computeDistanceKm(
    hub,
    riderPos ? { latitude: riderPos.lat, longitude: riderPos.lng } : null,
  );
  const { num, raw } = orderDisplayNumbers(order.orderNumber, String(order._id));

  const customer = (await mongoose.connection
    .collection('customer_users')
    .findOne({ _id: order.userId }, { projection: { name: 1, mobile: 1, phone: 1 } })) as any;

  const bay = await resolveDispatchBay(order);
  const rawItems = (order.items || []) as Array<Record<string, unknown>>;
  const missingImageIds = rawItems
    .map((item) => (!item.image && item.productId ? String(item.productId) : ''))
    .filter((id) => mongoose.isValidObjectId(id));
  const imageByProduct = new Map<string, string>();
  if (missingImageIds.length) {
    const { Product } = await import('../products/products.model');
    const products = (await Product.find({ _id: { $in: missingImageIds } })
      .select('imageUrl thumbnailUrl images')
      .lean()) as Array<{ _id: unknown; imageUrl?: string; thumbnailUrl?: string; images?: string[] }>;
    for (const product of products) {
      const image = String(product.imageUrl || product.thumbnailUrl || product.images?.[0] || '').trim();
      if (image) imageByProduct.set(String(product._id), image);
    }
  }

  return {
    id: String(order._id),
    num,
    raw,
    riderStage: order.riderStage || 'offered',
    status: order.status,
    bagCode: bagCodeFor(order),
    bay,
    items: rawItems.map((item) => ({
      id: String(item._id),
      name: item.productName || 'Item',
      // `"2 bunches"` — quantity plus the pack size, as the manifest renders it.
      qty: [item.quantity, item.variantSize].filter(Boolean).join(' ').trim() || String(item.quantity ?? 1),
      quantity: item.quantity ?? 1,
      image: String(item.image || imageByProduct.get(String(item.productId || '')) || '') || null,
      itemStatus: item.itemStatus || 'pending',
    })),
    pickup: {
      name: hub.name,
      address: hub.address,
      latitude: hub.latitude,
      longitude: hub.longitude,
    },
    customer: {
      name: customer?.name || 'Customer',
      // Real phone is never sent to the rider app — masked call endpoint handles it.
      maskedPhone: maskPhone(customer?.mobile || customer?.phone),
      phoneMasked: maskPhone(customer?.mobile || customer?.phone),
    },
    delivery: {
      address: formatAddressLine(order.deliveryAddress),
      landmark: order.deliveryAddress?.landmark || null,
      latitude: dropPin?.latitude ?? null,
      longitude: dropPin?.longitude ?? null,
    },
    payout: order.isAppReviewDemo ? 0 : Math.round(order.riderPayout || computeRiderPayout(distanceKm).total),
    paymentMode: paymentModeOf(order),
    codAmount: codAmountOf(order),
    distanceKm,
    distance: distanceDisplay(distanceKm),
    pickupDistanceKm,
    pickupDistance: distanceDisplay(pickupDistanceKm),
    etaMinutes,
    placedAt: (order as any).placedAt
      ? new Date((order as any).placedAt).toISOString()
      : (order as any).createdAt
        ? new Date((order as any).createdAt).toISOString()
        : null,
    ...riderWindowFields(order),
  };
}

// ─── Status transitions (API 28) ──────────────────────────────────────────────

/**
 * Legal rider-stage transitions. `delivered` is intentionally absent: it is only
 * reachable through proof-photo + GPS completion (`completeDelivery`), not status PATCH.
 */
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  offered: ['accepted'],
  // `at_store` is optional: a rider who never taps "I've arrived" can still go
  // straight from accepted to picked_up.
  accepted: ['at_store', 'picked_up', 'cancelled'],
  at_store: ['picked_up', 'cancelled'],
  picked_up: ['cancelled'],
  delivered: [],
  cancelled: [],
};

export interface OrderStatusResultDto {
  id: string;
  riderStage: string;
  status: string;
  updatedAt: string;
  cancellation?: { reason: string | null; note: string | null; reassigned: boolean };
}

export async function updateOrderStatus(
  pickerId: string,
  orderId: string,
  input: {
    status: 'accepted' | 'at_store' | 'picked_up' | 'cancelled';
    reason?: RiderCancelReason;
    note?: string;
    itemsVerified?: boolean;
    location?: { latitude: number; longitude: number };
  },
): Promise<OrderStatusResultDto> {
  if (input.status === 'accepted') return acceptOrder(pickerId, orderId);
  if (input.status === 'at_store') return markArrivedAtStore(pickerId, orderId);
  if (input.status === 'picked_up') return confirmPickup(pickerId, orderId, input);
  return cancelOrder(pickerId, orderId, input);
}

/**
 * Rider marks themselves present at the darkstore.
 *
 * This is what lets the picker on the HSD device see that the rider is waiting,
 * and it starts the rider's wait-time clock. Only the rider holding the order
 * may set it, and only from `accepted` — arriving before accepting is not a
 * thing, and re-sending after pickup must not walk the stage backwards.
 */
async function markArrivedAtStore(pickerId: string, orderId: string): Promise<OrderStatusResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const arrivedAt = new Date();

  const updated = await Order.findOneAndUpdate(
    { _id: orderId, pickerId: userId, riderStage: 'accepted' },
    {
      $set: { riderStage: 'at_store', arrivedAtStoreAt: arrivedAt },
      $push: {
        timeline: { status: 'rider_at_store', timestamp: arrivedAt, actor: 'rider', note: 'Rider arrived at the darkstore' },
      },
    },
    { new: true },
  );

  if (!updated) {
    // Either not this rider's order, or it has already moved past `accepted`.
    const current = await Order.findById(orderId).select('pickerId riderStage updatedAt status').lean() as any;
    if (!current) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    if (String(current.pickerId || '') !== pickerId) {
      throw new AppError('This order is not assigned to you.', 403, 'NOT_ASSIGNED_TO_RIDER');
    }
    if (current.riderStage === 'at_store') {
      // Idempotent replay of the Arrived tap.
      return { id: orderId, riderStage: 'at_store', status: current.status, updatedAt: new Date(current.updatedAt).toISOString() };
    }
    throw AppError.conflict('Order is not in a state where arrival can be marked.', 'INVALID_TRANSITION');
  }

  // Tell the darkstore (HSD) and the customer apps that the rider is waiting.
  emitOrderStatus(orderId, {
    status: updated.status,
    riderStage: 'at_store',
    orderNumber: updated.orderNumber,
    arrivedAtStoreAt: arrivedAt.toISOString(),
  });
  emitToHubRiders(String(updated.offerHubKey || ''), 'order:rider_at_store', {
    orderId,
    orderNumber: updated.orderNumber,
    riderId: pickerId,
  });

  return {
    id: orderId,
    riderStage: 'at_store',
    status: updated.status,
    updatedAt: new Date(updated.updatedAt).toISOString(),
  };
}

/**
 * Claims an offered order.
 *
 * The claim is a single conditional `findOneAndUpdate` on `pickerId: null`, which
 * is what makes it safe under contention: exactly one of two concurrent riders
 * matches, and the loser gets `409 ORDER_ALREADY_ASSIGNED`.
 */
const MAX_CONCURRENT_ORDERS = Math.max(
  1,
  Number(process.env.RIDER_MAX_CONCURRENT_ORDERS || 3),
);

async function acceptOrder(pickerId: string, orderId: string): Promise<OrderStatusResultDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);

  const user = (await PickerUser.findById(pickerId).select('isOnline status currentLocationId workforceRole isAppReviewDemo').lean()) as any;
  if (!user?.isOnline) throw new AppError('Go online before accepting orders.', 403, 'RIDER_OFFLINE');
  if (user.workforceRole === 'picker') {
    throw new AppError('This account cannot take deliveries.', 403, 'ROLE_MISMATCH');
  }

  // A rider may hold several orders at once, but not without limit — an
  // unbounded queue means orders sit with someone who cannot deliver them.
  // Expire first so a stale hold does not consume a slot.
  await expireOverdueAcceptedOrders({ pickerId, limit: 10 });
  const held = await Order.countDocuments({
    pickerId: userId,
    riderStage: { $in: ['accepted', 'at_store', 'picked_up'] },
    status: { $nin: ['delivered', 'cancelled'] },
  });

  if (held >= MAX_CONCURRENT_ORDERS) {
    throw new AppError(
      `You are already carrying ${held} orders. Finish one before accepting another.`,
      409,
      'RIDER_AT_CAPACITY',
    );
  }

  const existing = await Order.findById(orderId).select('pickerId riderStage status orderNumber offerHubKey offerExpiresAt distanceKm deliveryAddress deliveryType isAppReviewDemo').lean();
  if (!existing) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  if ((existing as any).status === 'cancelled') {
    throw new AppError('This order has been cancelled', 409, 'ORDER_CANCELLED');
  }

  if (String((existing as any).pickerId || '') === pickerId) {
    // Idempotent replay of the Accept tap.
    const order = await Order.findById(orderId);
    return { id: orderId, riderStage: order!.riderStage || 'accepted', status: order!.status, updatedAt: new Date(order!.updatedAt).toISOString() };
  }
  const riderAccount = (await PickerUser.findById(pickerId).select('vehicleType deliveryMode').lean()) as { vehicleType?: string | null; deliveryMode?: string | null } | null;
  const orderKind = (existing as { deliveryType?: string }).deliveryType === 'bulk' ? 'bulk' : 'standard';
  if (riderOrderKind(riderAccount) !== orderKind) {
    throw AppError.conflict(
      orderKind === 'bulk'
        ? 'Bulk orders are for auto accounts.'
        : 'Single orders are for bike, scooty and cycle accounts.',
      'ORDER_MODE_MISMATCH',
    );
  }
  if ((existing as any).pickerId) {
    throw AppError.conflict('Another rider has already accepted this order.', 'ORDER_ALREADY_ASSIGNED');
  }
  // Distinct codes: a null/non-offered stage means packing handoff has not opened
  // the offer yet — do not mislabel that as another rider winning the race.
  const stage = (existing as any).riderStage || null;
  if (stage !== 'offered') {
    if (stage == null || stage === '' || stage === 'pending') {
      throw AppError.conflict(
        'This order is not offered for delivery yet. Wait until packing handoff completes.',
        'ORDER_NOT_OFFERED',
      );
    }
    if (['accepted', 'at_store', 'picked_up', 'delivered'].includes(String(stage))) {
      throw AppError.conflict('Another rider has already accepted this order.', 'ORDER_ALREADY_ASSIGNED');
    }
    throw AppError.conflict(
      `This order cannot be accepted in its current delivery stage (${stage}).`,
      'INVALID_RIDER_STAGE',
    );
  }
  if (!OFFERABLE_ORDER_STATUSES.includes((existing as any).status)) {
    throw AppError.conflict('This order is no longer available.', 'INVALID_TRANSITION');
  }
  // Do not refuse on offerExpiresAt — that clock only triggers hub rebroadcast.
  // The conditional claim below is the real first-accept-wins gate.
  const reviewOrder = (existing as { isAppReviewDemo?: boolean }).isAppReviewDemo === true;
  const reviewRider = user.isAppReviewDemo === true;
  if (reviewOrder !== reviewRider) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }
  const { assertWithinMaxOrderLifetime } = await import('../orders/order-auto-cancel.service');
  assertWithinMaxOrderLifetime(existing as { createdAt?: Date; status?: string; orderNumber?: string });
  await assertRiderCanTakeHub(pickerId, user.currentLocationId, (existing as any).offerHubKey);

  const hub = await resolveHubForOrder(existing as any);
  const distanceKm = (existing as any).distanceKm ?? computeDistanceKm(hub, (existing as any).deliveryAddress);
  const payout = computeRiderPayout(distanceKm);
  const acceptedAt = new Date();
  const deliveryDeadlineAt = deliveryDeadlineFromAcceptance(acceptedAt);

  const maxLifetimeCreatedAfter = new Date(Date.now() - maxLifetimeCancelMinutes() * 60_000);
  const claimed = await Order.findOneAndUpdate(
    {
      _id: orderId,
      pickerId: null,
      riderStage: 'offered',
      status: { $in: OFFERABLE_ORDER_STATUSES },
      // Race with the 60m auto-cancel sweeper: refuse accept if createdAt is already past the lifetime.
      ...(reviewOrder ? {} : { createdAt: { $gt: maxLifetimeCreatedAfter } }),
    },
    {
      $set: {
        pickerId: userId,
        riderStage: 'accepted',
        acceptedAt,
        assignedAt: acceptedAt,
        deliveryDeadlineAt,
        offerExpiresAt: null,
        riderPayout: reviewOrder ? 0 : payout.total,
        riderEarningBreakdown: reviewOrder ? { base: 0, distance: 0, incentive: 0 } : { base: payout.base, distance: payout.distance },
        ...(distanceKm != null ? { distanceKm, etaMinutes: computeEtaMinutes(distanceKm) } : {}),
        ...(hub.key ? { offerHubKey: hub.key } : {}),
        bagCode: bagCodeFor(existing as any),
      },
      // `status` is deliberately untouched: acceptance is not a customer-visible
      // milestone, but the timeline records it for the ops feed.
      $push: { timeline: { status: 'accepted', timestamp: acceptedAt, actor: 'rider', note: 'Rider accepted the order' } },
    },
    { new: true },
  );

  if (!claimed) {
    const latest = (await Order.findById(orderId)
      .select('createdAt status orderNumber pickerId riderStage')
      .lean()) as { createdAt?: Date; status?: string; orderNumber?: string; pickerId?: unknown } | null;
    if (latest) {
      assertWithinMaxOrderLifetime(latest);
    }
    logger.warn('[rider-accept] claim lost — another rider won the race', {
      orderId,
      orderNumber: (existing as any).orderNumber,
      riderId: pickerId,
    });
    throw AppError.conflict('Another rider has already accepted this order.', 'ORDER_ALREADY_ASSIGNED');
  }

  await PickerUser.updateOne({ _id: userId }, { $set: { activeOrderId: String(claimed._id) } });

  logger.info('[rider-accept] assignment success', {
    orderId: String(claimed._id),
    orderNumber: claimed.orderNumber,
    riderId: pickerId,
    offerHubKey: claimed.offerHubKey || (existing as any).offerHubKey || null,
    riderStage: 'accepted',
  });

  // Every other rider at the hub was shown this offer, so withdraw it now —
  // otherwise they keep a dead card on screen until its timer runs out and tap
  // Accept straight into a 409. Fire-and-forget: the claim is already committed.
  void (async () => {
    if (reviewOrder) return;
    const hub = String((existing as any).offerHubKey || DEFAULT_HUB_KEY);
    const orderKind =
      (existing as any).deliveryType === 'bulk' ? 'bulk' : 'standard';
    const others = (await listOnlineRiderIds(orderKind, hub)).filter(
      (id) => id !== pickerId && id !== String(userId),
    );
    await withdrawOffer(hub, orderId, pickerId, others);
  })();

  void fulfillment.notifyRiderAccepted(claimed);

  return {
    id: String(claimed._id),
    riderStage: 'accepted',
    status: claimed.status,
    updatedAt: new Date(claimed.updatedAt).toISOString(),
  };
}

/**
 * Ops-dashboard assignment/reassignment of a customer order to a rider app account.
 * Unlike `acceptOrder` it does not require an open offer or an online rider, but it
 * refuses once the bag has left the store, and releases the previous rider's hold.
 */
export type AssignableRider = {
  id: string;
  name: string;
  phone: string;
  kind: 'rider';
  hub: string | null;
  vehicle: string | null;
  availability: 'available';
};

/** Riders who can take work now: active account, online, and not on a break. */
async function availableRiderFilter(): Promise<Record<string, unknown>> {
  return {
    workforceRole: 'rider',
    status: 'ACTIVE',
    isOnline: true,
    onBreak: { $ne: true },
  };
}

/** True when the rider's current active order is still out for delivery. */
async function liveOrderIds(ids: string[]): Promise<Set<string>> {
  const valid = ids.filter((id) => mongoose.isValidObjectId(id));
  if (!valid.length) return new Set();
  const live = await Order.find({ _id: { $in: valid }, status: { $nin: ['delivered', 'cancelled'] } }).select('_id').lean();
  return new Set(live.map((o) => String(o._id)));
}

/**
 * Riders who can be given an order right now: active account, online,
 * not on break and not on a live delivery.
 * The rider who currently holds the order is excluded.
 */
export async function listAssignableRiders(excludeRiderId?: string | null): Promise<AssignableRider[]> {
  const filter = await availableRiderFilter();
  if (excludeRiderId && mongoose.isValidObjectId(excludeRiderId)) {
    filter._id = { ...(filter._id as Record<string, unknown>), $ne: new mongoose.Types.ObjectId(excludeRiderId) };
  }
  const riders = (await PickerUser.find(filter)
    .select('_id name phone currentLocationId activeOrderId vehicleType vehicleRegistrationNumber')
    .lean()) as Array<{
    _id: mongoose.Types.ObjectId;
    name?: string;
    phone?: string;
    currentLocationId?: string;
    activeOrderId?: string | null;
    vehicleType?: string;
    vehicleRegistrationNumber?: string;
  }>;
  const busy = await liveOrderIds(riders.map((r) => String(r.activeOrderId || '')).filter(Boolean));
  return riders
    .filter((r) => !r.activeOrderId || !busy.has(String(r.activeOrderId)))
    .map((r) => ({
      id: String(r._id),
      name: r.name || 'Rider',
      phone: r.phone || '',
      kind: 'rider' as const,
      hub: r.currentLocationId || null,
      vehicle: r.vehicleType ? [r.vehicleType, r.vehicleRegistrationNumber].filter(Boolean).join(' · ') : null,
      availability: 'available' as const,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Rejects a manual rider assignment that the availability rule would not allow. */
async function assertRiderAssignable(riderId: string, name: string): Promise<void> {
  const filter = await availableRiderFilter();
  const ok = await PickerUser.exists({ ...filter, _id: new mongoose.Types.ObjectId(riderId) });
  if (!ok) {
    throw new AppError(`${name} is not available: the rider must be online and not on a break.`, 409, 'RIDER_NOT_AVAILABLE');
  }
  const self = (await PickerUser.findById(riderId).select('activeOrderId').lean()) as { activeOrderId?: string | null } | null;
  if (self?.activeOrderId && (await liveOrderIds([String(self.activeOrderId)])).size) {
    throw new AppError(`${name} is already on a delivery.`, 409, 'RIDER_BUSY');
  }
}

export async function adminAssignRider(
  orderIdOrNumber: string,
  riderId: string,
  opts: { note?: string } = {},
): Promise<{ orderNumber: string; riderId: string; riderName: string; action: 'assigned' | 'reassigned' }> {
  if (!mongoose.isValidObjectId(riderId)) throw AppError.badRequest('riderId is invalid');
  const rider = (await PickerUser.findById(riderId).select('name status workforceRole').lean()) as
    | { _id: mongoose.Types.ObjectId; name?: string; status?: string; workforceRole?: string | null }
    | null;
  if (!rider) throw AppError.notFound('Rider');
  if (rider.workforceRole === 'picker') throw AppError.badRequest('This account is a picker, not a rider');
  if (rider.status !== 'ACTIVE') throw AppError.conflict(`${rider.name || 'This rider'} is not active (status ${rider.status || 'unknown'})`);

  const existing = await Order.findOne(orderFilter(orderIdOrNumber));
  if (!existing) throw AppError.notFound('Order');
  if (existing.status === 'cancelled' || existing.status === 'delivered') {
    throw AppError.conflict(`Order is ${existing.status}; a rider cannot be assigned`);
  }
  if (existing.riderStage === 'picked_up' || existing.riderStage === 'delivered') {
    throw AppError.conflict('The rider has already picked up this order');
  }

  const previousRiderId = existing.pickerId ? String(existing.pickerId) : null;
  const riderName = rider.name || 'rider';
  if (previousRiderId === String(rider._id)) {
    return { orderNumber: existing.orderNumber, riderId: previousRiderId, riderName, action: 'assigned' };
  }
  await assertRiderAssignable(String(rider._id), rider.name || 'This rider');
  const wasOffered = existing.riderStage === 'offered';

  const hub = await resolveHubForOrder(existing);
  const distanceKm = existing.distanceKm ?? computeDistanceKm(hub, existing.deliveryAddress as any);
  const payout = computeRiderPayout(distanceKm);
  const assignedAt = new Date();
  const action = previousRiderId ? 'reassigned' : 'assigned';

  existing.set({
    pickerId: rider._id,
    riderId: String(rider._id),
    riderStage: 'accepted',
    acceptedAt: assignedAt,
    assignedAt,
    deliveryDeadlineAt: deliveryDeadlineFromAcceptance(assignedAt),
    offerExpiresAt: null,
    riderPayout: payout.total,
    riderEarningBreakdown: { base: payout.base, distance: payout.distance },
    ...(distanceKm != null ? { distanceKm, etaMinutes: computeEtaMinutes(distanceKm) } : {}),
    ...(hub.key ? { offerHubKey: hub.key } : {}),
    bagCode: bagCodeFor(existing),
  });
  existing.timeline.push({
    status: 'accepted',
    timestamp: assignedAt,
    actor: 'admin',
    note: `${action === 'reassigned' ? 'Reassigned' : 'Assigned'} to ${riderName} by admin${opts.note ? ` — ${opts.note}` : ''}`,
  });
  await existing.save();

  const orderId = String(existing._id);
  if (previousRiderId) {
    await PickerUser.updateOne({ _id: previousRiderId, activeOrderId: orderId }, { $set: { activeOrderId: null } });
  }
  await PickerUser.updateOne({ _id: rider._id }, { $set: { activeOrderId: orderId } });

  if (wasOffered) {
    void (async () => {
      const others = (await PickerUser.find({ status: 'ACTIVE', isOnline: true, _id: { $ne: rider._id } })
        .select('_id')
        .lean()) as Array<{ _id: unknown }>;
      await withdrawOffer(String(existing.offerHubKey || DEFAULT_HUB_KEY), orderId, String(rider._id), others.map((o) => String(o._id)));
    })().catch((err) => logger.warn('[admin-assign] withdraw offer failed', { orderId, error: (err as Error).message }));
  }
  void notifyRiderAssigned(String(rider._id), orderId, {
    orderNum: existing.orderNumber,
    deliver: [existing.deliveryAddress?.line1, existing.deliveryAddress?.city].filter(Boolean).join(', '),
    payout: payout.total,
    time: String(existing.etaMinutes ?? 30),
    items: Array.isArray(existing.items) ? existing.items.length : 0,
  });
  void fulfillment.notifyRiderAccepted(existing);

  return { orderNumber: existing.orderNumber, riderId: String(rider._id), riderName, action };
}

async function confirmPickup(
  pickerId: string,
  orderId: string,
  input: { itemsVerified?: boolean; location?: { latitude: number; longitude: number } },
): Promise<OrderStatusResultDto> {
  const order = await loadOrderForRider(orderId, pickerId, { mustOwn: true });
  const stage = order.riderStage || 'offered';

  if (stage === 'picked_up') {
    return { id: orderId, riderStage: stage, status: order.status, updatedAt: new Date(order.updatedAt).toISOString() };
  }
  if (!ALLOWED_TRANSITIONS[stage]?.includes('picked_up')) {
    throw AppError.conflict(`Cannot confirm pickup from stage "${stage}".`, 'INVALID_TRANSITION');
  }
  if (input.itemsVerified === false) {
    throw AppError.conflict('Verify every item in the bag before confirming pickup.', 'ITEMS_NOT_VERIFIED');
  }
  if (!String(order.dispatchBay || '').trim()) {
    throw new AppError(
      'The bag is not on a rack yet. Collect it after the picker scans a rack.',
      409,
      'BAG_NOT_RACKED',
    );
  }

  const pickedUpAt = new Date();
  order.riderStage = 'picked_up';
  order.pickedUpAt = pickedUpAt;
  // Pickup *is* customer-visible, and `on-the-way` is the matching status in the
  // existing customer enum.
  if (order.status !== 'on-the-way') order.status = 'on-the-way';
  order.items = (order.items || []).map((item: any) => ({
    ...item,
    itemStatus: item.itemStatus === 'pending' ? 'picked' : item.itemStatus,
  }));
  order.timeline.push({ status: 'on-the-way', timestamp: pickedUpAt, actor: 'rider', note: 'Rider picked up the order' });
  await order.save();
  await fulfillment.releaseDispatchRack(order);
  void fulfillment.notifyOutForDelivery(order);

  return { id: orderId, riderStage: 'picked_up', status: order.status, updatedAt: new Date(order.updatedAt).toISOString() };
}

/**
 * Rider cancel before delivery: release this rider's hold and rebroadcast the
 * open offer to other eligible riders at the same hub. The customer order stays
 * live (`getting-packed`) — it is never cancelled on voluntary rider cancel.
 */
async function releaseRiderHoldAndReoffer(
  pickerId: string,
  order: {
    _id: unknown;
    orderNumber?: string;
    riderStage?: string | null;
    offerHubKey?: string | null;
    deliveryType?: string | null;
  },
  reason: RiderCancelReason,
  note?: string,
): Promise<OrderStatusResultDto> {
  const cancelledAt = new Date();
  const stage = order.riderStage || 'offered';
  const reasonCode = reason || 'other';

  const released = await Order.findOneAndUpdate(
    {
      _id: order._id,
      pickerId: new mongoose.Types.ObjectId(pickerId),
      riderStage: { $in: ['accepted', 'at_store', 'picked_up'] },
      status: { $nin: ['delivered', 'cancelled'] },
    },
    {
      $set: {
        pickerId: null,
        riderId: null,
        riderStage: 'offered',
        acceptedAt: null,
        arrivedAtStoreAt: null,
        pickedUpAt: null,
        deliveryDeadlineAt: null,
        riderCancellationReason: reasonCode,
        riderCancellationNote: note || '',
        riderCancelledAt: cancelledAt,
        // Customer-facing status stays packing — never cancel on rider drop.
        status: 'getting-packed',
        offerExpiresAt: null,
      },
      $inc: { riderReassignmentCount: 1 },
      $push: {
        timeline: {
          status: 'rider_cancelled',
          timestamp: cancelledAt,
          actor: 'rider',
          note: `Rider cancelled (${reasonCode})${note ? `: ${note}` : ''} — reoffered to hub`,
        },
      },
    },
    { new: true },
  );

  if (!released) {
    // Lost the race (another cancel / expiry) — surface current state.
    const latest = await Order.findById(order._id).select('status riderStage updatedAt pickerId').lean();
    if (!latest) throw AppError.notFound('Order');
    if (String((latest as { pickerId?: unknown }).pickerId || '') === pickerId) {
      throw AppError.conflict('Could not release this order. Please try again.', 'CANCEL_FAILED');
    }
    return {
      id: String(order._id),
      riderStage: 'cancelled',
      status: String((latest as { status?: string }).status || 'getting-packed'),
      updatedAt: new Date((latest as { updatedAt?: Date }).updatedAt || cancelledAt).toISOString(),
      cancellation: { reason: reasonCode, note: note || null, reassigned: true },
    };
  }

  await PickerUser.updateOne(
    { _id: new mongoose.Types.ObjectId(pickerId), activeOrderId: String(order._id) },
    { $set: { activeOrderId: null } },
  );

  Promise.resolve(
    PickerActionLog.create({
      userId: new mongoose.Types.ObjectId(pickerId),
      action: 'ORDER_CANCELLED',
      entityType: 'order',
      entityId: String(order._id),
      details: {
        orderNumber: order.orderNumber,
        stage,
        reason: reasonCode,
        note: note || '',
        reassigned: true,
      },
    }),
  ).catch(() => undefined);

  // Tell the cancelling rider their hold is gone (customer order is still live).
  emitOrderStatus(String(order._id), {
    status: 'getting-packed',
    riderStage: 'offered',
    orderNumber: order.orderNumber,
    cause: 'rider_reassign',
    note: `Released by rider (${reasonCode})`,
  });

  // First-accept-wins rebroadcast to every eligible online rider at this hub.
  try {
    await fulfillment.tryAutoAssignRiderForOrder(released as IOrder, { force: true });
  } catch (err) {
    logger.warn('[rider-cancel] hub reoffer failed after rider release', {
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      error: (err as Error).message,
    });
  }

  logger.info('[rider-cancel] released hold and reoffered to hub', {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    previousRiderId: pickerId,
    reason: reasonCode,
    hubKey: released.offerHubKey || order.offerHubKey || null,
  });

  return {
    id: String(order._id),
    riderStage: 'cancelled',
    status: 'getting-packed',
    updatedAt: new Date(released.updatedAt || cancelledAt).toISOString(),
    cancellation: { reason: reasonCode, note: note || null, reassigned: true },
  };
}

/**
 * Rider cancellation before delivery. Releases the rider hold and reoffers the
 * order to other hub riders. The customer order is not cancelled here — only
 * the 2-hour delivery-window sweeper cancels via `cancelUndeliveredRiderOrder`.
 */
async function cancelOrder(
  pickerId: string,
  orderId: string,
  input: { reason?: RiderCancelReason; note?: string; location?: { latitude: number; longitude: number } },
): Promise<OrderStatusResultDto> {
  const order = await loadOrderForRider(orderId, pickerId, { mustOwn: true });
  const stage = order.riderStage || 'offered';

  if (stage === 'delivered' || order.status === 'delivered') {
    throw AppError.conflict('A delivered order cannot be cancelled. Please contact support.', 'CANCELLATION_NOT_ALLOWED');
  }
  if (order.status === 'cancelled' || stage === 'cancelled') {
    return {
      id: orderId,
      riderStage: 'cancelled',
      status: String(order.status || 'cancelled'),
      updatedAt: new Date(order.updatedAt).toISOString(),
      cancellation: { reason: input.reason || null, note: input.note || null, reassigned: false },
    };
  }
  if (!ALLOWED_TRANSITIONS[stage]?.includes('cancelled')) {
    throw AppError.conflict(`Cannot cancel from stage "${stage}".`, 'CANCELLATION_NOT_ALLOWED');
  }

  return releaseRiderHoldAndReoffer(
    pickerId,
    order,
    (input.reason || 'other') as RiderCancelReason,
    input.note,
  );
}

// ─── Proof-of-delivery photo (API 29) ────────────────────────────────────────

export async function uploadProofPhoto(
  pickerId: string,
  orderId: string,
  file: Express.Multer.File,
  meta: { capturedAt?: Date; latitude?: number; longitude?: number },
): Promise<{ photoId: string; url: string; orderId: string; uploadedAt: string }> {
  const order = await loadOrderForRider(orderId, pickerId, { mustOwn: true });
  if (order.riderStage !== 'picked_up') {
    throw AppError.conflict('Proof of delivery can only be uploaded after pickup.', 'INVALID_ORDER_STAGE');
  }

  const stored = await storeProofOfDeliveryPhoto(file, pickerId);
  const photo = await PickerPodPhoto.create({
    pickerId: new mongoose.Types.ObjectId(pickerId),
    orderId: order._id,
    url: stored.url,
    fileName: stored.fileName,
    mimeType: stored.mimeType,
    sizeBytes: stored.sizeBytes,
    capturedAt: meta.capturedAt,
    latitude: meta.latitude,
    longitude: meta.longitude,
  });

  return {
    photoId: String(photo._id),
    url: photo.url,
    orderId: String(order._id),
    uploadedAt: new Date(photo.createdAt).toISOString(),
  };
}

/**
 * Resolves and consumes a proof photo. A missing photo is refused: the legacy
 * `photo: true` flag is not proof.
 */
export async function consumePodPhoto(params: {
  pickerId: string;
  photoId?: string;
  orderId?: mongoose.Types.ObjectId | string | null;
  batchId?: string | null;
  stopId?: string | null;
  /** Failure photos stay optional. Delivery completion must pass a photo id. */
  required?: boolean;
}): Promise<mongoose.Types.ObjectId | null> {
  if (!params.photoId) {
    if (params.required === false) return null;
    throw new AppError('A proof photo is required.', 400, 'PHOTO_REQUIRED');
  }

  const photo = await PickerPodPhoto.findOne({
    _id: params.photoId,
    pickerId: new mongoose.Types.ObjectId(params.pickerId),
  });
  if (!photo) throw AppError.badRequest('The proof-of-delivery photo could not be found. Please retake it.');

  if (params.orderId && photo.orderId && String(photo.orderId) !== String(params.orderId)) {
    throw AppError.badRequest('That proof-of-delivery photo belongs to a different order.');
  }
  if (params.stopId && photo.stopId && photo.stopId !== params.stopId) {
    throw AppError.badRequest('That proof-of-delivery photo belongs to a different stop.');
  }

  photo.consumedAt = new Date();
  if (params.orderId && !photo.orderId) photo.orderId = new mongoose.Types.ObjectId(String(params.orderId));
  if (params.batchId && !photo.batchId) photo.batchId = params.batchId;
  if (params.stopId && !photo.stopId) photo.stopId = params.stopId;
  await photo.save();

  return photo._id as mongoose.Types.ObjectId;
}

// ─── Complete delivery (API 30) ───────────────────────────────────────────────

export interface CompleteDeliveryDto {
  orderId: string;
  completed: boolean;
  deliveredAt: string;
  summary: { payout: number; tip: number; tripMinutes: number | null; distanceKm: number | null; tripsToday: number };
  cash: { collected: number | null; cashInHand: number };
  paymentStatus: 'paid' | 'cod_pending';
}

/**
 * Rider delivery completion. Proof is the delivery photo and a GPS fix within
 * 200 m of the drop. The customer code is not shown in the customer app, so it
 * is not accepted in place of that proof.
 */
export async function completeDelivery(
  pickerId: string,
  orderId: string,
  input: {
    otp?: string; photoId?: string; photo?: boolean;
    noContactDelivery?: boolean;
    codCollected?: number; location?: { latitude: number; longitude: number };
  },
): Promise<CompleteDeliveryDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const order = await loadOrderForRider(orderId, pickerId, { mustOwn: true });

  if (order.riderStage === 'delivered') {
    return buildCompletionSummary(order, pickerId, order.codCollectedAmount ?? null);
  }
  if (order.riderStage !== 'picked_up') {
    throw AppError.conflict('Complete pickup before delivering this order.', 'INVALID_ORDER_STAGE');
  }

  const orderCod = codAmountOf(order);
  if (input.noContactDelivery && orderCod != null && orderCod > 0) {
    throw new AppError('Cash on delivery orders cannot be left at the door. Collect the cash or report the customer unavailable.', 409, 'NO_CONTACT_COD_NOT_ALLOWED', { codAmount: orderCod });
  }

  const expectedCod = orderCod;
  if (expectedCod != null && expectedCod > 0) {
    if (input.codCollected == null) {
      throw new AppError(`Record the ${expectedCod} rupees collected for this COD order.`, 400, 'VALIDATION_ERROR', { codAmount: expectedCod });
    }
    if (Math.round(input.codCollected) !== expectedCod) {
      throw new AppError('The collected amount does not match the order total.', 409, 'COD_AMOUNT_MISMATCH', { codAmount: expectedCod });
    }
  }

  if (!input.photoId) {
    throw new AppError('A proof photo is required to complete this delivery.', 400, 'PHOTO_REQUIRED');
  }
  const photo = await PickerPodPhoto.findOne({
    _id: input.photoId,
    pickerId: userId,
  });
  if (!photo) throw AppError.badRequest('The proof-of-delivery photo could not be found. Please retake it.');
  if (photo.orderId && String(photo.orderId) !== String(order._id)) {
    throw AppError.badRequest('That proof-of-delivery photo belongs to a different order.');
  }

  const proof = await assertRiderAtDeliveryDrop(input.location, addressLatLng(order.deliveryAddress), formatAddressLine(order.deliveryAddress));

  const deliveredAt = new Date();
  const onTime = !order.slaDeadline || deliveredAt <= new Date(order.slaDeadline);
  const deliveredItems = (order.items || []).map((item: { toObject?: () => Record<string, unknown> }) => {
    const plain = typeof item.toObject === 'function' ? item.toObject() : { ...(item as Record<string, unknown>) };
    return { ...plain, itemStatus: 'delivered' };
  });
  const paymentStatus = expectedCod != null && expectedCod > 0
    ? 'cod_pending'
    : (order.paymentStatus === 'paid' ? order.paymentStatus : 'paid');

  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, pickerId: userId, riderStage: 'picked_up' },
    {
      $set: {
        riderStage: 'delivered',
        status: 'delivered',
        deliveredAt,
        otpVerified: false,
        podPhotoId: photo._id,
        paymentStatus,
        items: deliveredItems,
        ...(expectedCod != null && expectedCod > 0 ? { codCollectedAmount: Math.round(input.codCollected as number) } : {}),
        deliveryProof: deliveryProofFields(proof, input.location, deliveredAt),
      },
      $push: {
        timeline: {
          status: 'delivered',
          timestamp: deliveredAt,
          actor: 'rider',
          note: proofLocationNote(
            proof.pendingReview
              ? `Delivered — pending review: ${proof.reason}`
              : input.noContactDelivery ? 'Delivered — left at the door' : 'Delivered',
            input.location,
          ),
        },
      },
    },
    { new: true },
  );

  if (!claimed) {
    const current = await Order.findById(orderId);
    if (current && String(current.pickerId || '') === pickerId && current.riderStage === 'delivered') {
      return buildCompletionSummary(current, pickerId, current.codCollectedAmount ?? null);
    }
    throw AppError.conflict('Complete pickup before delivering this order.', 'INVALID_ORDER_STAGE');
  }

  try {
    await consumePodPhoto({ pickerId, photoId: input.photoId, orderId: claimed._id });
  } catch (err) {
    logger.warn('[PickerOrder] delivery claimed but photo consume failed', {
      orderId,
      error: (err as Error).message,
    });
  }

  if (!claimed.isAppReviewDemo && expectedCod != null && expectedCod > 0) {
    try {
      await recordCodCollection({
        pickerId,
        amount: claimed.codCollectedAmount as number,
        orderId: claimed._id,
        orderNumber: claimed.orderNumber,
        hubKey: claimed.offerHubKey,
      });
    } catch (err) {
      const message = (err as Error).message;
      logger.warn('[PickerOrder] delivery saved but COD ledger write failed', { orderId, error: message });
      alertCodLedgerFailure(claimed, claimed.codCollectedAmount as number, message);
    }
  }

  if (proof.pendingReview) alertDeliveryReview(claimed, proof.reason);

  if (!claimed.isAppReviewDemo && claimed.riderPayout) {
    try {
      await creditEarnings(
        pickerId,
        Math.round(claimed.riderPayout),
        `Delivery ${claimed.orderNumber || orderId}`,
        String(claimed._id),
        { pending: proof.pendingReview, category: 'delivery' },
      );
    } catch (err) {
      logger.warn('[PickerOrder] delivery saved but earnings credit failed', {
        orderId,
        error: (err as Error).message,
      });
    }
  }

  if (!claimed.isAppReviewDemo) {
  try {
    await creditTipForDeliveredOrder(claimed.toObject(), { pending: proof.pendingReview });
  } catch (err) {
    logger.warn('[PickerOrder] delivery saved but tip credit failed', {
      orderId,
      error: (err as Error).message,
    });
  }
  }

  await PickerUser.updateOne(
    { _id: userId },
    claimed.isAppReviewDemo
      ? { $set: { activeOrderId: null, lastSeenAt: deliveredAt } }
      : {
          $set: { activeOrderId: null, lastSeenAt: deliveredAt },
          $inc: { totalTrips: 1, ...(onTime ? { onTimeDeliveries: 1 } : { lateDeliveries: 1 }) },
        },
  );

  void fulfillment.notifyDelivered(claimed);

  return buildCompletionSummary(claimed, pickerId, claimed.codCollectedAmount ?? null);
}

async function buildCompletionSummary(order: any, pickerId: string, codCollected: number | null): Promise<CompleteDeliveryDto> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const deliveredAt = order.deliveredAt ? new Date(order.deliveredAt) : new Date();
  const acceptedAt = order.acceptedAt ? new Date(order.acceptedAt) : null;

  const [tripsToday, cashInHand] = await Promise.all([
    Order.countDocuments({
      pickerId: userId,
      riderStage: 'delivered',
      deliveredAt: { $gte: hubDayStart(deliveredAt), $lte: hubDayEnd(deliveredAt) },
    }),
    getCashInHand(pickerId),
  ]);

  return {
    orderId: String(order._id),
    completed: true,
    deliveredAt: deliveredAt.toISOString(),
    summary: {
      payout: Math.round(order.riderPayout || 0),
      tip: Math.round(order.deliveryTip || 0),
      tripMinutes: acceptedAt ? Math.max(1, Math.round((deliveredAt.getTime() - acceptedAt.getTime()) / 60000)) : null,
      distanceKm: order.distanceKm ?? null,
      tripsToday,
    },
    cash: { collected: codCollected, cashInHand },
    paymentStatus: order.paymentStatus === 'paid' ? 'paid' : 'cod_pending',
  };
}

// ─── Location tracking (API 31) ───────────────────────────────────────────────

export async function trackLocation(
  pickerId: string,
  input: {
    latitude: number; longitude: number; accuracy?: number; speed?: number; heading?: number;
    recordedAt?: Date; orderId?: string; batchId?: string; batteryLevel?: number;
  },
): Promise<{ tracked: boolean; recordedAt: string; nextPingSeconds: number }> {
  const userId = new mongoose.Types.ObjectId(pickerId);
  const user = (await PickerUser.findById(pickerId).select('preferences').lean()) as any;

  // The Privacy Policy promises the Settings toggle actually stops tracking.
  if (user?.preferences?.locationSharing === false) {
    throw new AppError('Location sharing is turned off in your settings.', 403, 'LOCATION_SHARING_DISABLED');
  }

  const recordedAt = input.recordedAt ? new Date(input.recordedAt) : new Date();

  await Promise.all([
    PickerLocationPing.create({
      pickerId: userId,
      latitude: input.latitude,
      longitude: input.longitude,
      accuracy: input.accuracy,
      speed: input.speed,
      heading: input.heading,
      batteryLevel: input.batteryLevel,
      orderId: input.orderId ? new mongoose.Types.ObjectId(input.orderId) : null,
      batchId: input.batchId || null,
      recordedAt,
    }),
    PickerUser.updateOne(
      { _id: userId },
      {
        $set: {
          gpsLocation: { latitude: input.latitude, longitude: input.longitude, timestamp: recordedAt },
          lastSeenAt: recordedAt,
          ...(input.batteryLevel != null ? { batteryLevel: input.batteryLevel } : {}),
        },
      },
    ),
  ]);

  void fulfillment.broadcastRiderGps(pickerId, input.latitude, input.longitude, input.orderId, input.heading);

  return { tracked: true, recordedAt: recordedAt.toISOString(), nextPingSeconds: pickerConfig.locationPingSeconds };
}

// ─── Delivery history (API 45) ────────────────────────────────────────────────

export interface HistoryOrderDto {
  id: string;
  num: string;
  deliveredAt: string;
  time: string;
  addr: string;
  items: number;
  dist: string | null;
  distanceKm: number | null;
  payout: number;
  type: 'standard' | 'bulk';
  batchId: string | null;
  status: 'delivered' | 'failed' | 'cancelled';
  codCollected: number | null;
}

export async function listDeliveryHistory(
  pickerId: string,
  params: { type: 'all' | 'standard' | 'bulk'; dateFrom?: string; dateTo?: string; page: number; limit: number },
): Promise<{ orders: HistoryOrderDto[]; total: number; page: number; limit: number; totalPages: number }> {
  const query: Record<string, unknown> = {
    pickerId: new mongoose.Types.ObjectId(pickerId),
    riderStage: { $in: ['delivered', 'cancelled'] },
  };
  if (params.type !== 'all') query.deliveryType = params.type;

  const from = parseHubDate(params.dateFrom);
  const to = parseHubDate(params.dateTo);
  if (from || to) {
    const range: Record<string, Date> = {};
    if (from) range.$gte = from;
    if (to) range.$lte = hubDayEnd(to);
    query.deliveredAt = range;
  }

  const skip = (params.page - 1) * params.limit;
  const [rows, total] = await Promise.all([
    Order.find(query).sort({ deliveredAt: -1, updatedAt: -1 }).skip(skip).limit(params.limit).lean(),
    Order.countDocuments(query),
  ]);

  const now = new Date();
  const orders: HistoryOrderDto[] = (rows as any[]).map((order) => {
    const { num } = orderDisplayNumbers(order.orderNumber, String(order._id));
    const at = new Date(order.deliveredAt || order.deliveryFailedAt || order.updatedAt);
    return {
      id: String(order._id),
      num,
      deliveredAt: at.toISOString(),
      time: relativeDateTimeDisplay(at, now),
      addr: formatAddressLine(order.deliveryAddress),
      items: Array.isArray(order.items) ? order.items.length : 0,
      dist: distanceDisplay(order.distanceKm ?? null),
      distanceKm: order.distanceKm ?? null,
      payout: Math.round(order.riderPayout || 0),
      type: order.deliveryType === 'bulk' ? 'bulk' : 'standard',
      batchId: order.bulkBatchId || null,
      status: order.deliveryFailedAt ? 'failed' : order.riderStage === 'delivered' ? 'delivered' : 'cancelled',
      codCollected: order.codCollectedAmount ?? null,
    };
  });

  return { orders, total, page: params.page, limit: params.limit, totalPages: Math.max(1, Math.ceil(total / params.limit)) };
}
