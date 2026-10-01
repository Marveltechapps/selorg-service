import type { Server as HttpServer } from 'http';
import { Schema } from 'mongoose';
import { Server as IOServer, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { logger } from '../utils/logger';
import { getRedisClient } from '../database/redis';
import { eventBus } from '../events/eventBus';
import { EVENT_TYPES } from '../events/eventTypes';
import { Alert } from '../modules/shared/shared.models';
import { NotificationHistory } from '../modules/admin/notification-campaign.model';
import { Order } from '../modules/orders/order.model';

const JWT_SECRET = process.env.JWT_SECRET || 'insecure-default';
// Picker tokens may use a separate secret — fall back to the shared JWT_SECRET.
const PICKER_JWT_SECRET = process.env.PICKER_JWT_SECRET || JWT_SECRET;
const RIDER_GPS_TTL_SECONDS = 60;

// Rooms:
//   admin              — all admin sockets
//   order:{orderId}    — anyone subscribed to a specific order (customer, admin, rider)
//   rider:{riderId}    — the rider's own personal channel

interface AuthedSocket extends Socket {
  data: { userId: string; role: 'customer' | 'picker' | 'admin'; workforceRole?: string };
}

let io: IOServer | null = null;

export function initRealtime(httpServer: HttpServer): IOServer {
  if (io) return io;
  io = new IOServer(httpServer, {
    cors: {
      origin: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()),
      credentials: true,
    },
  });

  // JWT handshake: tries the shared secret first, then the picker-specific secret.
  // Role is inferred from JWT payload shape (picker tokens carry `aud: 'picker'`).
  io.use((socket: Socket, next) => {
    const token = (socket.handshake.auth?.token || socket.handshake.query?.token) as string | undefined;
    if (!token) return next(new Error('Missing auth token'));
    let payload: Record<string, unknown> | null = null;
    for (const secret of [JWT_SECRET, PICKER_JWT_SECRET]) {
      try {
        payload = jwt.verify(token, secret) as Record<string, unknown>;
        break;
      } catch {
        // try next secret
      }
    }
    if (!payload) return next(new Error('Auth failed: invalid token'));
    const userId = String(payload.sub || payload.userId || payload.id || '');
    if (!userId) return next(new Error('Invalid token: no user id'));
    const aud = payload.aud;
    const isPickerAud = aud === 'picker' || (Array.isArray(aud) && aud.includes('picker'));
    const rawRole = String(payload.role || '').toLowerCase();
    const workforceRole = String(payload.workforceRole || '');
    const workforce = workforceRole.toLowerCase();
    const isPicker =
      isPickerAud ||
      Boolean(payload.sid) ||
      rawRole === 'picker' ||
      // A dashboard Rider Manager's login role is also 'rider'; dashboard tokens carry an email.
      (rawRole === 'rider' && !payload.email) ||
      workforce === 'picker' ||
      workforce === 'rider';
    // Dashboard JWTs use directory roles ("store manager", "finance", "super admin"),
    // not the literal string "admin". Those sockets still belong in the admin room.
    const isDashboard =
      !isPicker &&
      rawRole !== 'customer' &&
      (rawRole.length > 0 || Array.isArray(payload.permissions) || Boolean(payload.adminId));
    const role: AuthedSocket['data']['role'] = isPicker ? 'picker' : isDashboard ? 'admin' : 'customer';
    (socket as AuthedSocket).data = { userId, role, workforceRole };
    return next();
  });

  io.on('connection', (socket: Socket) => {
    const s = socket as AuthedSocket;
    const { userId, role } = s.data;
    logger.info(`[realtime] connected role=${role} user=${userId} sid=${s.id}`);

    if (role === 'admin') {
      s.join('admin');
      s.emit('realtime:ready', { role: 'admin', userId });
    }
    if (role === 'picker') {
      s.join(`rider:${userId}`);
      // Emit the actual workforce role ('rider' or 'picker') so the app and
      // debug panel see the correct label instead of the JWT audience name.
      const displayRole = s.data.workforceRole || role;
      s.emit('realtime:ready', { role: displayRole, userId });
    }

    // Customers/admin can subscribe to a specific order feed.
    s.on('order:subscribe', (orderId: string) => {
      if (typeof orderId === 'string' && orderId) s.join(`order:${orderId}`);
    });
    s.on('order:unsubscribe', (orderId: string) => {
      if (typeof orderId === 'string' && orderId) s.leave(`order:${orderId}`);
    });

    // Riders subscribe to a hub room to receive broadcast order events.
    s.on('subscribe:hub', (hubKey: string) => {
      if (role === 'picker' && typeof hubKey === 'string' && hubKey) {
        s.join(`hub:${hubKey}`);
      }
    });

    // Application-level heartbeat — rider app sends ping, expects pong within 8s.
    s.on('ping', () => s.emit('pong'));

    // Dev/script helper: admin sockets can push order:assigned directly to a rider room.
    if (role === 'admin') {
      s.on('admin:push_order', (data: { riderId: string; payload: Record<string, unknown> }) => {
        if (!data?.riderId) return;
        logger.info(`[realtime] admin:push_order riderId=${data.riderId}`);
        io!.to(`rider:${data.riderId}`).emit('order:assigned', { ...data.payload, ts: Date.now() });
      });
    }

    // Rider live GPS push (alternative to HTTP heartbeat).
    s.on('rider:gps', async (payload: { lat: number; lng: number }) => {
      if (role !== 'picker') return;
      if (!payload || typeof payload.lat !== 'number' || typeof payload.lng !== 'number') return;
      await storeRiderPosition(userId, payload.lat, payload.lng);
      io?.to('admin').emit('rider:location', { riderId: userId, lat: payload.lat, lng: payload.lng, ts: Date.now() });
    });

    s.on('disconnect', () => {
      logger.info(`[realtime] disconnected user=${userId} sid=${s.id}`);
    });
  });

  // Bridge order lifecycle events from the event bus to connected rider sockets.
  // These events are emitted by fulfillment.service and need to reach riders
  // watching hub rooms and their personal rider:{id} rooms.
  const RIDER_EVENTS: string[] = [
    EVENT_TYPES.ORDER_HANDED_OVER,
    EVENT_TYPES.ORDER_HHD_SCANNED,
    EVENT_TYPES.ORDER_PICKED,
    EVENT_TYPES.ORDER_RIDER_ACCEPTED,
    EVENT_TYPES.ORDER_OUT_FOR_DELIVERY,
    EVENT_TYPES.ORDER_DISPATCHED,
  ];
  RIDER_EVENTS.forEach(event => {
    eventBus.on(event, (payload: Record<string, unknown> = {}) => {
      if (!io) return;
      const body = { event, ...payload, ts: Date.now() };
      const hubKey = String(payload.hubKey || payload.offerHubKey || '');
      if (hubKey) io.to(`hub:${hubKey}`).emit(event, body);
      if (payload.pickerId) io.to(`rider:${String(payload.pickerId)}`).emit(event, body);
      // Also emit as order:status so the app's generic status handler fires.
      if (payload.orderId) {
        io.to(`order:${String(payload.orderId)}`).emit('order:status', body);
      }
    });
  });

  const OPS_ORDER_EVENTS: string[] = [
    EVENT_TYPES.ORDER_CREATED,
    EVENT_TYPES.ORDER_CONFIRMED,
    EVENT_TYPES.ORDER_CANCELLED,
    EVENT_TYPES.ORDER_PICKING_STARTED,
    EVENT_TYPES.ORDER_PICKED,
    EVENT_TYPES.ORDER_HHD_SCANNED,
    EVENT_TYPES.ORDER_HANDED_OVER,
    EVENT_TYPES.ORDER_RIDER_ACCEPTED,
    EVENT_TYPES.ORDER_OUT_FOR_DELIVERY,
    EVENT_TYPES.ORDER_DISPATCHED,
    EVENT_TYPES.ORDER_DELIVERED,
    EVENT_TYPES.INVENTORY_LOW_STOCK,
    EVENT_TYPES.INVENTORY_UPDATED,
    EVENT_TYPES.PAYMENT_FAILED,
    EVENT_TYPES.PAYMENT_SUCCEEDED,
  ];
  OPS_ORDER_EVENTS.forEach((event) => {
    eventBus.on(event, (payload: Record<string, unknown> = {}) => {
      const detail = { event, orderId: payload.orderId ? String(payload.orderId) : undefined };
      emitOpsUpdate('alerts', detail);
      emitOpsUpdate('exceptions', detail);
      if (
        event === EVENT_TYPES.ORDER_HHD_SCANNED ||
        event === EVENT_TYPES.ORDER_PICKED ||
        event === EVENT_TYPES.ORDER_PICKING_STARTED ||
        event === EVENT_TYPES.ORDER_HANDED_OVER
      ) {
        emitOpsUpdate('scanner', detail);
      }
    });
  });

  bindOpsModelHooks();

  logger.info('[realtime] Socket.IO initialized');
  return io;
}

export function getIO(): IOServer | null {
  return io;
}

export type OpsScope = 'exceptions' | 'scanner' | 'alerts';

const opsTimers = new Map<OpsScope, ReturnType<typeof setTimeout>>();

/** Tell every connected dashboard to refresh one live operations panel. */
export function emitOpsUpdate(scope: OpsScope, detail: Record<string, unknown> = {}): void {
  const previous = opsTimers.get(scope);
  if (previous) clearTimeout(previous);
  opsTimers.set(
    scope,
    setTimeout(() => {
      opsTimers.delete(scope);
      if (!io) return;
      io.to('admin').emit('ops:update', { scope, ...detail, ts: Date.now() });
    }, 300),
  );
}

function bindOpsModelHooks(): void {
  const hooked = new WeakSet<object>();
  const watch = (schema: Schema, scopes: OpsScope[]) => {
    if (hooked.has(schema)) return;
    hooked.add(schema);
    const fire = () => {
      for (const scope of scopes) emitOpsUpdate(scope);
    };
    schema.post('save', fire);
    schema.post('insertMany', fire);
    schema.post('findOneAndUpdate', fire);
    schema.post('updateOne', fire);
    schema.post('updateMany', fire);
  };

  watch(Alert.schema, ['exceptions', 'alerts']);
  watch(NotificationHistory.schema, ['alerts']);
  watch(Order.schema, ['alerts', 'exceptions']);
}

// ─── Emit helpers ────────────────────────────────────────────────────────────
// These are safe to call even when Socket.IO hasn't been initialized (unit tests,
// worker processes) — they no-op instead of throwing.

export function emitOrderStatus(orderId: string, payload: Record<string, unknown>): void {
  if (!io) return;
  io.to(`order:${orderId}`).emit('order:status', { orderId, ...payload, ts: Date.now() });
  io.to('admin').emit('order:status', { orderId, ...payload, ts: Date.now() });
}

export function emitOrderAssigned(orderId: string, riderId: string, payload: object = {}): void {
  if (!io) return;
  io.to(`rider:${riderId}`).emit('order:assigned', { orderId, ...payload, ts: Date.now() });
  io.to('admin').emit('order:assigned', { orderId, riderId, ...payload, ts: Date.now() });
}

/**
 * Broadcasts to every rider socket subscribed to a hub.
 *
 * Used for the open-offer model: one order is shown to all online riders at the
 * darkstore, and the first to accept claims it.
 */
export function emitToHubRiders(hubKey: string, event: string, payload: object): void {
  if (!io || !hubKey) return;
  io.to(`hub:${hubKey}`).emit(event, { ...payload, ts: Date.now() });
}

/**
 * Tells every rider at the hub that an offer is gone, so the losing riders'
 * cards and alerts disappear instead of sitting there until they expire.
 */
export function emitOrderTaken(hubKey: string, orderId: string, takenBy: string): void {
  if (!io) return;
  const body = { orderId, takenBy, ts: Date.now() };
  if (hubKey) io.to(`hub:${hubKey}`).emit('order:taken', body);
  io.to('admin').emit('order:taken', body);
}

/** Personal event for one picker/rider (`rider:{id}` room, joined by every workforce socket). */
export function emitToPicker(pickerId: string, event: string, payload: object = {}): void {
  if (!io || !pickerId) return;
  io.to(`rider:${pickerId}`).emit(event, { ...payload, ts: Date.now() });
}

/** Shift / attendance state changed for a workforce user (start, checkout, auto-checkout). */
export function emitWorkforceShiftUpdate(userId: string, payload: Record<string, unknown>): void {
  if (!io) return;
  const body = { userId, ...payload, ts: Date.now() };
  io.to(`rider:${userId}`).emit('shift:updated', body);
  io.to('admin').emit('shift:updated', body);
}

export function emitRiderLocation(riderId: string, lat: number, lng: number): void {
  if (!io) return;
  io.to('admin').emit('rider:location', { riderId, lat, lng, ts: Date.now() });
}

// ─── Redis-backed rider position store ────────────────────────────────────────
// Keys: `rider:pos:{riderId}` → JSON `{ lat, lng, ts }`, TTL 60s. Falls back to
// a process-local map when Redis is not configured (dev / tests).

const memoryPositions = new Map<string, { lat: number; lng: number; ts: number }>();

export async function storeRiderPosition(riderId: string, lat: number, lng: number): Promise<void> {
  const record = { lat, lng, ts: Date.now() };
  const redis = getRedisClient();
  if (redis) {
    try {
      await redis.set(`rider:pos:${riderId}`, JSON.stringify(record), 'EX', RIDER_GPS_TTL_SECONDS);
      return;
    } catch (err) {
      logger.warn(`[realtime] redis set failed, using memory fallback: ${(err as Error).message}`);
    }
  }
  memoryPositions.set(riderId, record);
}

/**
 * One rider's last known position, or null when they have not pinged inside the
 * TTL. Used to show the rider how far they are from the pickup hub.
 */
export async function getRiderPosition(
  riderId: string,
): Promise<{ lat: number; lng: number; ts: number } | null> {
  const redis = getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(`rider:pos:${riderId}`);
      if (!raw) return null;
      return JSON.parse(raw) as { lat: number; lng: number; ts: number };
    } catch (err) {
      logger.warn(`[realtime] redis get failed, using memory fallback: ${(err as Error).message}`);
    }
  }
  return memoryPositions.get(riderId) ?? null;
}

export async function listActiveRiderPositions(): Promise<Array<{ riderId: string; lat: number; lng: number; ts: number }>> {
  const redis = getRedisClient();
  if (redis) {
    try {
      const keys = await redis.keys('rider:pos:*');
      if (!keys.length) return [];
      const values = await redis.mget(keys);
      return keys
        .map((k, i) => {
          const v = values[i];
          if (!v) return null;
          try {
            const parsed = JSON.parse(v) as { lat: number; lng: number; ts: number };
            return { riderId: k.replace('rider:pos:', ''), ...parsed };
          } catch {
            return null;
          }
        })
        .filter((x): x is { riderId: string; lat: number; lng: number; ts: number } => x !== null);
    } catch (err) {
      logger.warn(`[realtime] redis keys failed, using memory fallback: ${(err as Error).message}`);
    }
  }
  // Prune memory-fallback entries older than the TTL.
  const cutoff = Date.now() - RIDER_GPS_TTL_SECONDS * 1000;
  const out: Array<{ riderId: string; lat: number; lng: number; ts: number }> = [];
  for (const [riderId, rec] of memoryPositions.entries()) {
    if (rec.ts < cutoff) {
      memoryPositions.delete(riderId);
      continue;
    }
    out.push({ riderId, ...rec });
  }
  return out;
}
