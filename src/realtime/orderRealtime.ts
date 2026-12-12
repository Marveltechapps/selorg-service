import type { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { logger } from '../utils/logger';
import { eventBus } from '../events/eventBus';
import { EVENT_TYPES } from '../events/eventTypes';
import { tokenBlocklist } from '../utils/auth';
import { PICKER_JWT_SECRET, PICKER_TOKEN_AUDIENCE } from '../modules/picker/picker.auth.service';
import { DEFAULT_HUB_KEY } from '../modules/orders/fulfillment.service';
import mongoose from 'mongoose';
import { isAllowedOrigin } from '../config/cors';
import { Order } from '../modules/orders/order.model';
import { PickerUser } from '../modules/picker/picker.models';
import { resolveCustomerFromToken } from '../middleware/auth.middleware';
import { customerEmitRooms, customerRoom, orderRoom } from './customer-emit-rooms';
import { shapeRealtimePayload, type RealtimeEventInput } from './customer-event-payload';
import { attachSocketAdapter } from './socket-redis.adapter';
import { appReviewActors } from '../modules/app-review/app-review.runtime';
import { isAppReviewHhdUser } from '../modules/hhd/hhd.review-access';

type ActorRole = 'hhd' | 'rider' | 'customer';

interface AuthedSocketData {
  role: ActorRole;
  userId: string;
  hubKey?: string | null;
}

type OrderEventPayload = {
  orderId?: string;
  orderNumber?: string;
  userId?: string;
  hubKey?: string | null;
  offerHubKey?: string | null;
  pickerId?: string | null;
  rackCode?: string | null;
  dispatchBay?: string | null;
  bagCode?: string | null;
  status?: string | null;
  riderStage?: string | null;
  [key: string]: unknown;
};

let hhdIo: Server | null = null;
let pickerIo: Server | null = null;
let customerIo: Server | null = null;
let listenersBound = false;

/** Test-only hub resolver override (skips Mongo). */
let hhdHubResolverForTests: ((userId: string) => Promise<string>) | null = null;

function assertTestOnly(name: string): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(`${name} is available only when NODE_ENV=test`);
  }
}

/** Test-only: inject / clear the HSD Socket.IO server. */
export function __setHhdIoForTests(io: Server | null): void {
  assertTestOnly('__setHhdIoForTests');
  hhdIo = io;
}

/** Test-only: override hub resolution used by refreshHhdHub. */
export function __setHhdHubResolverForTests(
  resolver: ((userId: string) => Promise<string>) | null,
): void {
  assertTestOnly('__setHhdHubResolverForTests');
  hhdHubResolverForTests = resolver;
}

function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required for realtime auth');
  return secret;
}

function hubRoom(hubKey?: string | null): string {
  return `hub:${String(hubKey || DEFAULT_HUB_KEY).trim() || DEFAULT_HUB_KEY}`;
}

function riderRoom(pickerId: string): string {
  return `rider:${pickerId}`;
}

async function customerOwnsOrder(userId: string, orderId: string): Promise<{ id: string; orderNumber: string } | null> {
  if (!mongoose.isValidObjectId(userId)) return null;
  const key = String(orderId || '').trim();
  if (!key) return null;
  const or: Record<string, unknown>[] = [{ orderNumber: key }];
  if (mongoose.isValidObjectId(key)) or.push({ _id: key });
  const doc = await Order.findOne({ $or: or, userId }).select('_id orderNumber').lean();
  if (!doc) return null;
  return { id: String(doc._id), orderNumber: doc.orderNumber ? String(doc.orderNumber) : '' };
}

function corsOriginCheck(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
  if (!origin || isAllowedOrigin(origin)) {
    callback(null, true);
    return;
  }
  callback(null, false);
}

/** Hub for an HHD socket. The handshake value is ignored; the stored assignment wins. */
async function hhdOwnHub(userId: string): Promise<string> {
  if (!userId) return '';
  if (hhdHubResolverForTests) {
    return String((await hhdHubResolverForTests(userId)) || '').trim();
  }
  if (mongoose.connection.readyState !== 1) return '';
  try {
    const { resolveOperatorHub } = await import('../modules/hhd/hhd.claim');
    return String((await resolveOperatorHub(userId)) || '').trim();
  } catch (err) {
    logger.warn('[realtime] hhd hub lookup failed', { error: (err as Error).message });
    return '';
  }
}

async function authHhd(socket: Socket): Promise<AuthedSocketData> {
  const token = String(socket.handshake.auth?.token || socket.handshake.query?.token || '').trim();
  const { verifyHhdAccessToken } = await import('../modules/hhd/hhd.socket-auth');
  const claims = await verifyHhdAccessToken(token, requireJwtSecret());
  const hubKey = await hhdOwnHub(claims.id);
  return { role: 'hhd', userId: claims.id, hubKey };
}

async function riderOwnHub(userId: string): Promise<string> {
  if (!mongoose.isValidObjectId(userId) || mongoose.connection.readyState !== 1) return '';
  const user = await PickerUser.findById(userId).select('currentLocationId').lean() as { currentLocationId?: string | null } | null;
  return String(user?.currentLocationId || '').trim();
}

async function authPicker(socket: Socket): Promise<AuthedSocketData> {
  const token = String(socket.handshake.auth?.token || socket.handshake.query?.token || '').trim();
  if (!token) throw new Error('AUTH_REQUIRED');
  // Match HTTP picker auth: verify signature only (audience may be absent on older tokens).
  const decoded = jwt.verify(token, PICKER_JWT_SECRET) as { sub?: string; id?: string; aud?: string | string[] };
  const aud = decoded.aud;
  if (aud && aud !== PICKER_TOKEN_AUDIENCE && !(Array.isArray(aud) && aud.includes(PICKER_TOKEN_AUDIENCE))) {
    throw new Error('AUTH_REQUIRED');
  }
  const userId = String(decoded.sub || decoded.id || '');
  if (!userId) throw new Error('AUTH_REQUIRED');
  // The handshake hub is client-supplied. Rooms follow the rider's stored hub only.
  const hubKey = await riderOwnHub(userId);
  return { role: 'rider', userId, hubKey };
}

async function authCustomer(socket: Socket): Promise<AuthedSocketData> {
  const token = String(socket.handshake.auth?.token || socket.handshake.query?.token || '').trim();
  if (!token) throw new Error('AUTH_REQUIRED');
  if (await tokenBlocklist.has(token)) throw new Error('AUTH_REQUIRED');
  let resolved;
  try {
    resolved = await resolveCustomerFromToken(token);
  } catch {
    throw new Error('AUTH_REQUIRED');
  }
  if (
    !resolved ||
    resolved === 'blocked' ||
    resolved === 'inactive' ||
    resolved === 'wrong_audience' ||
    resolved === 'revoked' ||
    typeof resolved === 'string'
  ) {
    throw new Error('AUTH_REQUIRED');
  }
  return { role: 'customer', userId: String(resolved._id) };
}

function maxSocketsPerProcess(): number {
  const raw = Number(process.env.SOCKET_MAX_CONNECTIONS_PER_PROCESS || 5_000);
  if (!Number.isFinite(raw) || raw < 100) return 5_000;
  return Math.min(50_000, Math.floor(raw));
}

function maxSocketsPerUser(): number {
  const raw = Number(process.env.SOCKET_MAX_CONNECTIONS_PER_USER || 5);
  if (!Number.isFinite(raw) || raw < 1) return 5;
  return Math.min(20, Math.floor(raw));
}

const orderSocketsByUser = new Map<string, Set<string>>();

function trackOrderSocket(userKey: string, sid: string): boolean {
  let set = orderSocketsByUser.get(userKey);
  if (!set) {
    set = new Set();
    orderSocketsByUser.set(userKey, set);
  }
  if (set.size >= maxSocketsPerUser()) return false;
  set.add(sid);
  return true;
}

function untrackOrderSocket(userKey: string, sid: string): void {
  const set = orderSocketsByUser.get(userKey);
  if (!set) return;
  set.delete(sid);
  if (set.size === 0) orderSocketsByUser.delete(userKey);
}

function attachAuth(
  io: Server,
  authenticate: (socket: Socket) => Promise<AuthedSocketData>,
  onJoin: (socket: Socket, data: AuthedSocketData) => void,
): void {
  io.use(async (socket, next) => {
    try {
      if (typeof io.engine?.clientsCount === 'number' && io.engine.clientsCount >= maxSocketsPerProcess()) {
        next(new Error('Server at connection capacity'));
        return;
      }
      const data = await authenticate(socket);
      (socket.data as AuthedSocketData) = data;
      next();
    } catch (err) {
      logger.warn('[realtime] socket auth failed', { error: (err as Error).message });
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const data = socket.data as AuthedSocketData;
    const userKey = `${data.role}:${data.userId}`;
    if (!trackOrderSocket(userKey, socket.id)) {
      socket.emit('realtime:error', { code: 'TOO_MANY_CONNECTIONS', message: 'Too many active connections for this account' });
      socket.disconnect(true);
      return;
    }
    onJoin(socket, data);
    socket.emit('realtime:ready', { role: data.role, userId: data.userId });
    socket.on('disconnect', () => {
      untrackOrderSocket(userKey, socket.id);
    });
  });
}

function publicPayload(event: string, payload: OrderEventPayload): Record<string, unknown> {
  return shapeRealtimePayload(event, payload as RealtimeEventInput);
}

function emitToHhd(hubKey: string | null | undefined, event: string, payload: OrderEventPayload): void {
  if (!hhdIo) return;
  const body = publicPayload(event, payload);
  hhdIo.to(hubRoom(hubKey)).emit(event, body);
  // Prototype clients listen for assignorder:assigned
  if (event === EVENT_TYPES.ORDER_CREATED || event === EVENT_TYPES.ORDER_CONFIRMED) {
    hhdIo.to(hubRoom(hubKey)).emit('assignorder:assigned', body);
    hhdIo.to(hubRoom(hubKey)).emit('order:available', body);
  }
}

function emitToRiders(hubKey: string | null | undefined, event: string, payload: OrderEventPayload): void {
  if (!pickerIo) return;
  const body = publicPayload(event, payload);
  pickerIo.to(hubRoom(hubKey)).emit(event, body);
  if (payload.pickerId) {
    pickerIo.to(riderRoom(String(payload.pickerId))).emit(event, body);
  }
  // INFO-02: one ready-for-dispatch delivery per logical handover — personal room
  // when assigned, otherwise hub broadcast for open offers.
  if (event === EVENT_TYPES.ORDER_HANDED_OVER) {
    if (payload.pickerId) {
      pickerIo.to(riderRoom(String(payload.pickerId))).emit('order:ready_for_dispatch', body);
    } else {
      pickerIo.to(hubRoom(hubKey)).emit('order:ready_for_dispatch', body);
    }
  }
}

function emitToCustomer(userId: string | null | undefined, event: string, payload: OrderEventPayload): void {
  if (!customerIo || !userId) return;
  const body = publicPayload(event, payload);
  customerIo.to(customerEmitRooms(String(userId), payload.orderId)).emit(event, body);
}

function isReviewEvent(payload: OrderEventPayload): boolean {
  if (payload.isAppReviewDemo === true) return true;
  return String(payload.orderNumber || '').startsWith('REV-DEMO-');
}

function emitReviewEvent(event: string, payload: OrderEventPayload): void {
  const body = publicPayload(event, payload);
  const actors = appReviewActors();
  if (hhdIo && actors.hhdUserId) hhdIo.to(`hhd:${actors.hhdUserId}`).emit(event, body);
  if (pickerIo && actors.riderId) pickerIo.to(riderRoom(actors.riderId)).emit(event, body);
}

function bindEventBridge(): void {
  if (listenersBound) return;
  listenersBound = true;

  const bridge = (event: string) => {
    eventBus.on(event, (payload: OrderEventPayload = {}) => {
      try {
        if (isReviewEvent(payload)) {
          emitReviewEvent(event, payload);
          return;
        }
        const hub = payload.hubKey || payload.offerHubKey || DEFAULT_HUB_KEY;
        if (
          event === EVENT_TYPES.ORDER_CREATED ||
          event === EVENT_TYPES.ORDER_CONFIRMED ||
          event === EVENT_TYPES.ORDER_CANCELLED
        ) {
          emitToHhd(hub, event, payload);
        }
        if (
          event === EVENT_TYPES.ORDER_HANDED_OVER ||
          event === EVENT_TYPES.ORDER_HHD_SCANNED ||
          event === EVENT_TYPES.ORDER_PICKED ||
          event === EVENT_TYPES.ORDER_RIDER_ACCEPTED ||
          event === EVENT_TYPES.ORDER_OUT_FOR_DELIVERY ||
          event === EVENT_TYPES.ORDER_DISPATCHED
        ) {
          emitToRiders(hub, event, payload);
        }
        if (
          event === EVENT_TYPES.ORDER_CONFIRMED ||
          event === EVENT_TYPES.ORDER_PICKING_STARTED ||
          event === EVENT_TYPES.ORDER_HANDED_OVER ||
          event === EVENT_TYPES.ORDER_RIDER_ACCEPTED ||
          event === EVENT_TYPES.ORDER_OUT_FOR_DELIVERY ||
          event === EVENT_TYPES.ORDER_ARRIVED ||
          event === EVENT_TYPES.ORDER_DELIVERED ||
          event === EVENT_TYPES.ORDER_CANCELLED
        ) {
          emitToCustomer(payload.userId ? String(payload.userId) : null, event, payload);
        }
      } catch (err) {
        logger.warn('[realtime] event bridge failed', { event, error: (err as Error).message });
      }
    });
  };

  Object.values(EVENT_TYPES).forEach((event) => bridge(event));
}

/**
 * Attach Socket.IO namespaces used by HSD, Rider, and Customer/Web apps.
 * Safe to call once per process after the HTTP server is created.
 */
export function initOrderRealtime(httpServer: HttpServer): void {
  if (hhdIo || pickerIo || customerIo) return;

  const common = {
    cors: { origin: corsOriginCheck, credentials: true },
    transports: ['websocket', 'polling'] as ('websocket' | 'polling')[],
    pingInterval: 25_000,
    pingTimeout: 60_000,
    maxHttpBufferSize: 1e6,
    perMessageDeflate: false,
  };

  hhdIo = new Server(httpServer, { ...common, path: '/hhd-socket.io' });
  pickerIo = new Server(httpServer, { ...common, path: '/picker-socket.io' });
  customerIo = new Server(httpServer, { ...common, path: '/customer-socket.io' });
  attachSocketAdapter(hhdIo);
  attachSocketAdapter(pickerIo);
  attachSocketAdapter(customerIo);

  attachAuth(hhdIo, authHhd, (socket, data) => {
    if (data.hubKey) socket.join(hubRoom(data.hubKey));
    socket.join(`hhd:${data.userId}`);
    void isAppReviewHhdUser(data.userId).then((demo) => {
      if (demo && data.hubKey) socket.leave(hubRoom(data.hubKey));
    });
    // Read live socket.data — hub may move after shift start / store reassignment.
    socket.on('subscribe:hub', (hubKey: string) => {
      void isAppReviewHhdUser(data.userId).then((demo) => {
        if (demo) return;
        const own = String((socket.data as AuthedSocketData).hubKey || '');
        if (typeof hubKey !== 'string' || !own || hubKey !== own) return;
        socket.join(hubRoom(own));
      });
    });
  });

  attachAuth(pickerIo, authPicker, (socket, data) => {
    if (data.hubKey) socket.join(hubRoom(data.hubKey));
    socket.join(riderRoom(data.userId));
    void PickerUser.findById(data.userId).select('isAppReviewDemo').lean().then((user) => {
      const row = user as { isAppReviewDemo?: boolean } | null;
      if (row?.isAppReviewDemo === true && data.hubKey) socket.leave(hubRoom(data.hubKey));
    });
    socket.on('subscribe:hub', (hubKey: string) => {
      void PickerUser.findById(data.userId).select('isAppReviewDemo').lean().then((user) => {
        const row = user as { isAppReviewDemo?: boolean } | null;
        if (row?.isAppReviewDemo === true) return;
        const own = String(data.hubKey || '');
        if (typeof hubKey !== 'string' || !own || hubKey !== own) return;
        socket.join(hubRoom(own));
      });
    });
  });

  attachAuth(customerIo, authCustomer, (socket, data) => {
    socket.join(customerRoom(data.userId));
    socket.on('subscribe:order', (orderId: unknown) => {
      const id = String(orderId || '').trim();
      if (!id) return;
      void customerOwnsOrder(data.userId, id)
        .then((owned) => {
          if (!owned) return;
          socket.join(orderRoom(owned.id));
          if (owned.orderNumber) socket.join(orderRoom(owned.orderNumber));
        })
        .catch((err) => {
          logger.warn('[realtime] subscribe:order rejected', { err });
        });
    });
    socket.on('unsubscribe:order', (orderId: unknown) => {
      const id = String(orderId || '').trim();
      if (id) socket.leave(orderRoom(id));
    });
  });

  bindEventBridge();
  logger.info('[realtime] order sockets ready', {
    paths: ['/hhd-socket.io', '/picker-socket.io', '/customer-socket.io'],
  });
}

/** Drop live sockets when an admin blocks or deactivates the customer. */
export async function closeOrderRealtime(): Promise<void> {
  const servers = [hhdIo, pickerIo, customerIo].filter(Boolean) as Server[];
  hhdIo = null;
  pickerIo = null;
  customerIo = null;
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
        }),
    ),
  );
}

export function disconnectCustomerSockets(userId: string): void {
  if (!customerIo || !userId) return;
  customerIo.in(customerRoom(String(userId))).disconnectSockets(true);
}

/** Drop live HSD sockets after logout, session rotation, or account deactivation. */
export function disconnectHhdSockets(userId: string): void {
  if (!hhdIo || !userId) return;
  hhdIo.in(`hhd:${String(userId)}`).disconnectSockets(true);
}

type HhdHubSocket = {
  data: AuthedSocketData;
  leave: (room: string) => void | Promise<void>;
  join: (room: string) => void | Promise<void>;
  emit: (event: string, payload: unknown) => void;
};

/**
 * Move recording sockets from their stored hub room to `newHub`.
 * Exported for unit tests with mock/recording sockets.
 */
export async function applyHhdHubRoomMove(
  sockets: HhdHubSocket[],
  newHub: string,
): Promise<{ previousHubKey: string | null; hubKey: string | null }> {
  const next = String(newHub || '').trim();
  let previousHubKey: string | null = null;
  for (const socket of sockets) {
    const data = socket.data;
    const oldHub = String(data.hubKey || '').trim();
    if (previousHubKey === null && oldHub) previousHubKey = oldHub;
    if (oldHub && oldHub !== next) {
      await socket.leave(hubRoom(oldHub));
    }
    if (next && next !== oldHub) {
      await socket.join(hubRoom(next));
    }
    data.hubKey = next || null;
    // Skip redundant client reloads when the hub did not change.
    if (oldHub === next) continue;
    socket.emit('hub:changed', {
      hubKey: next || null,
      previousHubKey: oldHub || null,
      at: new Date().toISOString(),
    });
  }
  return { previousHubKey, hubKey: next || null };
}

/**
 * Re-resolve the operator hub and move every live HSD socket for that user.
 * Call after shift start/end, picker↔HSD link/unlink, and store reassignment.
 */
export async function refreshHhdHub(userId: string): Promise<void> {
  if (!hhdIo || !userId) return;
  // Errors propagate so callers (afterPickerShiftChange) can retry. No-op when
  // the namespace is down or the operator has no live sockets.
  const newHub = await hhdOwnHub(userId);
  const sockets = (await hhdIo.in(`hhd:${String(userId)}`).fetchSockets()) as unknown as HhdHubSocket[];
  if (!sockets.length) return;
  await applyHhdHubRoomMove(sockets, newHub);
}

/** Direct emit helpers for services that already know the audience. */
export const orderRealtime = {
  refreshHhdHub,
  notifyHhdHub(hubKey: string | null | undefined, event: string, payload: OrderEventPayload): void {
    emitToHhd(hubKey, event, payload);
  },
  notifyHhdUser(userId: string | null | undefined, event: string, body: Record<string, unknown>): void {
    if (!hhdIo || !userId) return;
    hhdIo.to(`hhd:${userId}`).emit(event, body);
  },
  notifyRiders(hubKey: string | null | undefined, event: string, payload: OrderEventPayload): void {
    emitToRiders(hubKey, event, payload);
  },
  notifyCustomer(userId: string | null | undefined, event: string, payload: OrderEventPayload): void {
    emitToCustomer(userId, event, payload);
  },
  publishInboxNotification(
    userId: string | null | undefined,
    doc: {
      _id?: unknown;
      title?: string;
      body?: string;
      read?: boolean;
      category?: string;
      data?: Record<string, unknown>;
      createdAt?: Date | string;
      deliveryStatus?: string;
    },
  ): void {
    if (!customerIo || !userId || !doc?._id) return;
    const createdAt =
      doc.createdAt instanceof Date
        ? doc.createdAt.toISOString()
        : doc.createdAt || new Date().toISOString();
    customerIo.to(customerRoom(String(userId))).emit('notification:created', {
      id: String(doc._id),
      title: doc.title || '',
      body: doc.body || '',
      read: Boolean(doc.read),
      category: doc.category || 'system',
      data: doc.data || {},
      createdAt,
      deliveryStatus: doc.deliveryStatus,
    });
  },
  emitRiderGps(input: {
    orderId: string;
    userId?: string | null;
    latitude: number;
    longitude: number;
    heading?: number | null;
  }): void {
    if (!customerIo || !input.orderId) return;
    const body = {
      event: 'rider:location',
      orderId: input.orderId,
      latitude: input.latitude,
      longitude: input.longitude,
      heading: input.heading ?? null,
      at: new Date().toISOString(),
    };
    const rooms = input.userId
      ? customerEmitRooms(String(input.userId), input.orderId)
      : [orderRoom(input.orderId)];
    customerIo.to(rooms).emit('rider:location', body);
  },
};
