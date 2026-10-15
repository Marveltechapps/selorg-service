import type { z } from 'zod';
import { PickerNotification } from '../picker/picker.models';
import { PickerBulkBatch, type IBulkBatchStop, type IPickerBulkBatch } from '../picker/picker.rider.models';
import { pickerConfig } from '../picker/picker.config';
import { haversineKm, hasCoords } from '../picker/picker.format';
import { AppError } from '../../utils/AppError';
import { loadBatch } from './batch.service';
import { PLANNING_STATUSES, assertFresh, audit, escapeRx, isDuplicateKey, istTime, nextSequence, type Actor, type StoreScope } from './ops.shared';
import type { CreateRouteInput, UpdateRouteInput, routeQuerySchema } from './ops.validation';

/** Leg length used when either end has no coordinates. */
const FALLBACK_LEG_KM = 3;
/** A route can be planned or changed until the batch leaves the store. */
const ROUTABLE_STATUSES = [...PLANNING_STATUSES, 'ready'];

type Point = { lat?: number; lng?: number };
const pointOf = (s: Pick<IBulkBatchStop, 'latitude' | 'longitude'>): Point => ({ lat: s.latitude, lng: s.longitude });
const legKm = (a: Point, b: Point) =>
  hasCoords(a.lat, a.lng) && hasCoords(b.lat, b.lng) ? Math.round(haversineKm(a.lat!, a.lng!, b.lat!, b.lng!) * 10) / 10 : FALLBACK_LEG_KM;

/** Greedy nearest-neighbour from the store; stops without coordinates keep their batch order at the end. */
function optimise(hub: Point, stops: IBulkBatchStop[]): string[] {
  const located = stops.filter((s) => hasCoords(s.latitude, s.longitude));
  const rest = stops.filter((s) => !hasCoords(s.latitude, s.longitude)).sort((a, b) => a.seq - b.seq);
  const order: string[] = [];
  let at = hub;
  const pool = [...located];
  while (pool.length) {
    let best = 0;
    for (let i = 1; i < pool.length; i++) if (legKm(at, pointOf(pool[i])) < legKm(at, pointOf(pool[best]))) best = i;
    const [next] = pool.splice(best, 1);
    order.push(next.orderNumber);
    at = pointOf(next);
  }
  return [...order, ...rest.map((s) => s.orderNumber)];
}

function plan(batch: Pick<IPickerBulkBatch, 'hubLatitude' | 'hubLongitude' | 'stops'>, sequence: string[], startAt: Date) {
  const byNumber = new Map(batch.stops.map((s) => [s.orderNumber, s]));
  let at: Point = { lat: batch.hubLatitude, lng: batch.hubLongitude };
  let km = 0;
  let minutes = 0;
  const legs = sequence.map((n, i) => {
    const stop = byNumber.get(n)!;
    const leg = legKm(at, pointOf(stop));
    km += leg;
    minutes += Math.round(leg * pickerConfig.minutesPerKm) + (i === 0 ? 0 : pickerConfig.minutesPerStopBuffer);
    at = pointOf(stop);
    return {
      seq: i + 1,
      stopId: stop.stopId,
      orderNumber: n,
      client: stop.customerName,
      address: stop.address,
      bags: stop.bags ?? 1,
      legKm: leg,
      distanceKm: Math.round(km * 10) / 10,
      etaMinutes: minutes,
      eta: istTime(new Date(startAt.getTime() + minutes * 60_000)),
      status: stop.status,
    };
  });
  return { legs, distanceKm: Math.round(km * 10) / 10, minutes: minutes + pickerConfig.minutesPerStopBuffer };
}

function assertSequence(batch: IPickerBulkBatch, sequence: string[]) {
  const expected = new Set(batch.stops.map((s) => s.orderNumber));
  const valid = sequence.length === expected.size && sequence.every((n) => expected.has(n));
  if (!valid) throw AppError.badRequest('The stop order must list every order on the batch exactly once', [{ field: 'sequence', message: 'Mismatch with batch orders' }]);
}

export function toRouteRow(b: IPickerBulkBatch & { updatedAt?: Date }) {
  const r = b.route!;
  const p = plan(b, r.sequence, new Date(r.plannedStartAt));
  return {
    routeId: r.routeId,
    batchId: b.batchId,
    version: r.version,
    publishedVersion: r.publishedVersion ?? null,
    status: r.status,
    statusLabel: r.status === 'published' ? `Published v${r.version}` : r.publishedVersion ? `Draft v${r.version} (v${r.publishedVersion} live)` : `Draft v${r.version}`,
    optimised: r.optimised,
    plannedStartAt: r.plannedStartAt,
    plannedStart: istTime(r.plannedStartAt),
    publishedAt: r.publishedAt ?? null,
    publishedBy: r.publishedBy ?? null,
    batchStatus: b.status,
    store: { id: b.storeId ?? '', code: b.storeCode ?? '', name: b.storeName ?? '' },
    vehicle: b.vehicleRegistrationNumber ?? '',
    operator: b.operatorName ?? '',
    stops: p.legs,
    totals: { stops: p.legs.length, distanceKm: p.distanceKm, minutes: p.minutes, finish: istTime(new Date(new Date(r.plannedStartAt).getTime() + p.minutes * 60_000)) },
    locked: !ROUTABLE_STATUSES.includes(b.status),
    updatedAt: new Date(b.updatedAt ?? Date.now()).toISOString(),
  };
}

export async function listRoutes(query: z.infer<typeof routeQuerySchema>, scope: StoreScope) {
  const base: Record<string, unknown> = { source: 'admin', ...(scope === null ? {} : { storeId: { $in: scope } }) };
  const tabs: Record<string, Record<string, unknown>> = {
    draft: { 'route.status': 'draft', status: { $in: ROUTABLE_STATUSES } },
    published: { 'route.status': 'published', status: { $nin: ['completed', 'cancelled'] } },
    completed: { route: { $ne: null }, status: 'completed' },
  };
  const filter: Record<string, unknown> = { ...base, ...tabs[query.tab] };
  if (query.q) {
    const rx = escapeRx(query.q);
    filter.$or = [{ 'route.routeId': rx }, { batchId: rx }, { operatorName: rx }, { vehicleRegistrationNumber: rx }];
  }
  const [docs, total, draft, published, unrouted] = await Promise.all([
    PickerBulkBatch.find(filter).sort({ 'route.plannedStartAt': 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
    PickerBulkBatch.countDocuments(filter),
    PickerBulkBatch.countDocuments({ ...base, ...tabs.draft }),
    PickerBulkBatch.countDocuments({ ...base, ...tabs.published }),
    PickerBulkBatch.find({ ...base, route: null, status: { $in: ROUTABLE_STATUSES } })
      .select('batchId operatorName vehicleRegistrationNumber storeCode stops.orderNumber stops.customerName stops.seq')
      .sort({ assignedAt: 1 })
      .lean(),
  ]);
  return {
    rows: (docs as unknown as IPickerBulkBatch[]).map(toRouteRow),
    total,
    page: query.page,
    limit: query.limit,
    kpis: { draft, published, unrouted: unrouted.length },
    unrouted: (unrouted as unknown as IPickerBulkBatch[]).map((b) => ({
      batchId: b.batchId,
      operator: b.operatorName ?? '',
      vehicle: b.vehicleRegistrationNumber ?? '',
      storeCode: b.storeCode ?? '',
      orders: [...b.stops].sort((x, y) => x.seq - y.seq).map((s) => ({ orderNumber: s.orderNumber, client: s.customerName })),
    })),
  };
}

async function loadRouted(routeId: string, scope: StoreScope) {
  const doc = await PickerBulkBatch.findOne({ source: 'admin', 'route.routeId': routeId }).select('batchId');
  if (!doc) throw AppError.notFound('Route', routeId);
  return loadBatch(doc.batchId, scope);
}

function assertEditable(batch: IPickerBulkBatch) {
  if (!ROUTABLE_STATUSES.includes(batch.status)) throw AppError.conflict(`${batch.batchId} is ${batch.status}; its route is locked`, 'ROUTE_LOCKED');
}

export async function createRoute(input: CreateRouteInput, scope: StoreScope, actor: Actor) {
  const batch = await loadBatch(input.batchId, scope);
  assertEditable(batch);
  if (batch.route) throw AppError.conflict(`${batch.batchId} already has route ${batch.route.routeId}`, 'ROUTE_EXISTS');
  if (input.sequence) assertSequence(batch, input.sequence);
  const sequence = input.sequence ?? optimise({ lat: batch.hubLatitude, lng: batch.hubLongitude }, batch.stops);

  for (let attempt = 0; attempt < 3; attempt++) {
    const routeId = await nextSequence(PickerBulkBatch, 'route.routeId', 'RTE', 300);
    try {
      const saved = await PickerBulkBatch.findOneAndUpdate(
        { _id: batch._id, route: null, status: { $in: ROUTABLE_STATUSES } },
        {
          $set: {
            route: { routeId, version: 1, status: 'draft', plannedStartAt: input.plannedStart, sequence, optimised: !input.sequence, createdBy: actor.name, createdAt: new Date() },
          },
        },
        { new: true },
      ).lean();
      if (!saved) throw AppError.conflict(`${batch.batchId} changed meanwhile. Reload and try again.`, 'STALE_RECORD');
      const row = toRouteRow(saved as unknown as IPickerBulkBatch);
      await audit('bd-route', actor, 'bulk_route_create', 'BulkRoute', routeId, {
        batchId: batch.batchId,
        plannedStart: input.plannedStart,
        sequence,
        optimised: !input.sequence,
        distanceKm: row.totals.distanceKm,
      });
      return row;
    } catch (err) {
      if (!isDuplicateKey(err) || attempt === 2) throw err;
    }
  }
  throw AppError.conflict('Could not allocate a route number. Try again.', 'STALE_RECORD');
}

export async function updateRoute(routeId: string, input: UpdateRouteInput, scope: StoreScope, actor: Actor) {
  const batch = await loadRouted(routeId, scope);
  assertEditable(batch);
  assertFresh(batch.updatedAt, input.updatedAt, 'route');
  const route = batch.route!;
  if (input.sequence) assertSequence(batch, input.sequence);

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (input.plannedStart && new Date(route.plannedStartAt).getTime() !== input.plannedStart.getTime()) {
    changes.plannedStart = { from: route.plannedStartAt, to: input.plannedStart };
  }
  if (input.sequence && JSON.stringify(route.sequence) !== JSON.stringify(input.sequence)) {
    changes.sequence = { from: route.sequence, to: input.sequence };
  }
  if (!Object.keys(changes).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

  const $set: Record<string, unknown> = {};
  if (changes.plannedStart) $set['route.plannedStartAt'] = input.plannedStart;
  if (changes.sequence) Object.assign($set, { 'route.sequence': input.sequence, 'route.optimised': false });
  // A published route is never edited in place: the driver keeps the live version until the new one is published.
  if (route.status === 'published') {
    Object.assign($set, { 'route.version': route.version + 1, 'route.status': 'draft' });
    changes.version = { from: route.version, to: route.version + 1 };
  }
  const saved = await PickerBulkBatch.findOneAndUpdate({ _id: batch._id, updatedAt: batch.updatedAt, status: { $in: ROUTABLE_STATUSES } }, { $set }, { new: true }).lean();
  if (!saved) throw AppError.conflict('This route was changed by someone else. Reload and try again.', 'STALE_RECORD');
  await audit('bd-route', actor, 'bulk_route_update', 'BulkRoute', routeId, { batchId: batch.batchId, changes });
  return toRouteRow(saved as unknown as IPickerBulkBatch);
}

/** Applies the draft to the batch stops and sends it to the driver app. */
export async function publishRoute(routeId: string, scope: StoreScope, actor: Actor) {
  const batch = await loadRouted(routeId, scope);
  assertEditable(batch);
  const route = batch.route!;
  if (route.status === 'published') throw AppError.conflict(`${routeId} v${route.version} is already published`, 'ALREADY_PUBLISHED');
  assertSequence(batch, route.sequence);

  const p = plan(batch, route.sequence, new Date(route.plannedStartAt));
  const position = new Map(p.legs.map((l) => [l.orderNumber, l]));
  const stops = batch.stops
    .map((s) => {
      const leg = position.get(s.orderNumber)!;
      const seq = leg.seq - 1;
      return { ...(s as unknown as { toObject: () => IBulkBatchStop }).toObject(), seq, bagCode: `BD${String(seq + 1).padStart(2, '0')}`, distanceKm: leg.legKm, etaMinutes: leg.etaMinutes };
    })
    .sort((a, b) => a.seq - b.seq);
  const publishedAt = new Date();
  const saved = await PickerBulkBatch.findOneAndUpdate(
    { _id: batch._id, updatedAt: batch.updatedAt, status: { $in: ROUTABLE_STATUSES }, 'route.status': 'draft' },
    {
      $set: {
        stops,
        currentStopId: stops[0]?.stopId ?? null,
        totalDistanceKm: p.distanceKm,
        estimatedMinutes: p.minutes,
        'route.status': 'published',
        'route.publishedVersion': route.version,
        'route.publishedAt': publishedAt,
        'route.publishedBy': actor.name,
      },
    },
    { new: true },
  ).lean();
  if (!saved) throw AppError.conflict('This route was changed by someone else. Reload and try again.', 'STALE_RECORD');

  const revised = (route.publishedVersion ?? 0) > 0;
  await PickerNotification.create({
    userId: batch.pickerId,
    type: 'bulk.route_published',
    title: revised ? `Route ${routeId} updated (v${route.version})` : `New route ${routeId}`,
    body: `${stops.length} stops · ${p.distanceKm} km · start ${istTime(route.plannedStartAt)} from ${batch.storeName || batch.storeCode || 'store'}`,
    data: { batchId: batch.batchId, routeId, version: route.version },
  });
  await audit('bd-route', actor, 'bulk_route_publish', 'BulkRoute', routeId, {
    batchId: batch.batchId,
    changes: { status: { from: 'draft', to: 'published' }, publishedVersion: { from: route.publishedVersion ?? null, to: route.version } },
    stops: route.sequence,
    distanceKm: p.distanceKm,
    driverNotified: true,
  });
  return toRouteRow(saved as unknown as IPickerBulkBatch);
}
