import type { Server as HttpServer } from 'http';
import mongoose, { Schema } from 'mongoose';
import { Server as IOServer, Socket } from 'socket.io';
import { logger } from '../utils/logger';
import { isAllowedOrigin } from '../config/cors';
import { getRedisClient, prefixedScanPattern, stripRedisKeyPrefix } from '../database/redis';
import { eventBus } from '../events/eventBus';
import { EVENT_TYPES } from '../events/eventTypes';
import { isAppReviewEventPayload } from '../modules/app-review/app-review.identity';
import { appReviewActors } from '../modules/app-review/app-review.runtime';
import { Alert } from '../modules/shared/shared.models';
import { NotificationAutomation, NotificationHistory, NotificationTemplate } from '../modules/admin/notification-campaign.model';
import { AuditLogModel } from './audit.service';
import { RefundRequest } from '../modules/orders/refund-request.model';
import { HHDAssignmentLog } from '../modules/hhd/hhd.models';
import { InventoryAdjustment as WarehouseAdjustment } from '../modules/warehouse/warehouse.models';
import { InventoryAdjustment as DarkstoreAdjustment } from '../modules/darkstore/darkstore.models';
import { Order } from '../modules/orders/order.model';
import { HHDAssignOrder, HHDCompletedOrder, HHDOrder, HHDRack, HHDScannedItem } from '../modules/hhd/hhd.models';
import { DarkstoreDevice, HSDDeviceIssue } from '../modules/darkstore/darkstore.models';
import { ProductionHSDDevice } from '../modules/production/production.models';
import { DarkStore, StagingRack } from '../modules/store/dark-store.model';
import { StoreInventory, WarehouseInventory } from '../modules/products/store-inventory.model';
import { Product } from '../modules/products/products.model';
import { GRN, InterWarehouseTransfer, StockAlert, StorageLocation, WarehouseLocation, WDTransferRequest } from '../modules/warehouse/warehouse.models';
import { StockTransfer } from '../modules/stock-transfer/stock-transfer.model';
import { WarehouseAudit } from '../modules/warehouse-audit/warehouse-audit.model';
import { GoodsReceipt } from '../modules/receiving/goods-receipt.model';
import { PickerBulkBatch, PickerOnboardingApplication } from '../modules/picker/picker.rider.models';
import { BulkDeliveryException } from '../modules/bulk-delivery/exception.model';
import { RiderApplication, Vehicle } from '../modules/rider/rider.models';
import {
  PickerActionLog,
  PickerAttendance,
  PickerDocument,
  PickerShift,
  PickerShiftAssignment,
  PickerTransaction,
  PickerUser,
  PickerWallet,
  PickerWithdrawalRequest,
} from '../modules/picker/picker.models';
import { WorkforcePayroll } from '../modules/payroll/workforce-payroll.model';
import { EarningRule, ShiftTemplate } from '../modules/admin/admin-workforce.models';
import { SupportTicket, SupportTicketNote } from '../modules/support/support-ticket.model';
import { SupportConversation } from '../modules/support-chat/support-conversation.model';
import { SupportMessage } from '../modules/support-chat/support-message.model';
import { City, Zone } from '../modules/admin/master-data.model';
import { AdminDirectoryUser } from '../modules/admin/admin-directory.model';
import { DashboardLoginUser } from '../modules/admin/admin-login.model';
import { Role } from '../modules/admin/role.model';
import {
  authenticateSocket,
  bindRealtimeServer,
  dashboardMayFollowOrder,
  emitAdmin,
  emitScopedOps,
  locationHints,
  orderLocationKeys,
  readHandshakeToken,
  rememberRiderHub,
  riderHub,
  roomsFor,
  type RealtimeIdentity,
} from './admin-realtime';
import { riderMayTakeHub } from '../modules/picker/picker.delivery-proof';
import { attachSocketAdapter } from '../realtime/socket-redis.adapter';

const RIDER_GPS_TTL_SECONDS = 60;

// Rooms are permission + location, not one shared admin channel:
//   admin-user:{id}                 — that dashboard login, so logout can disconnect it
//   admin:{topic}                   — network-wide roles with that module
//   admin:{topic}:store:{code}      — a location-scoped role's own store
//   order:{orderId}                 — an order the caller is allowed to follow
//   rider:{riderId}                 — the rider's own personal channel

interface AuthedSocket extends Socket {
  data: RealtimeIdentity;
}

let io: IOServer | null = null;

const SOCKET_ENGINE_OPTS = {
  // Align with LB idle (~60s) and HTTP keepAliveTimeout 65s on the API server.
  pingInterval: 25_000,
  pingTimeout: 60_000,
  maxHttpBufferSize: 1e6,
  perMessageDeflate: false as const,
  connectionStateRecovery: undefined,
};

/** Soft per-process connection cap (not a global 200k solution — scale with hosts). */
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

const socketsByUser = new Map<string, Set<string>>();

function trackSocket(userId: string, sid: string): boolean {
  let set = socketsByUser.get(userId);
  if (!set) {
    set = new Set();
    socketsByUser.set(userId, set);
  }
  if (set.size >= maxSocketsPerUser()) return false;
  set.add(sid);
  return true;
}

function untrackSocket(userId: string, sid: string): void {
  const set = socketsByUser.get(userId);
  if (!set) return;
  set.delete(sid);
  if (set.size === 0) socketsByUser.delete(userId);
}

export function initRealtime(httpServer: HttpServer): IOServer {
  if (io) return io;
  io = new IOServer(httpServer, {
    ...SOCKET_ENGINE_OPTS,
    cors: {
      origin: (origin, callback) => {
        if (!origin || isAllowedOrigin(origin)) callback(null, true);
        else callback(null, false);
      },
      credentials: true,
    },
  });
  bindRealtimeServer(io);
  attachSocketAdapter(io);

  // Handshake uses the same revocation, audience, role and scope checks as authenticateAdmin.
  io.use((socket: Socket, next) => {
    void (async () => {
      try {
        const engine = (io as IOServer).engine;
        if (engine && typeof engine.clientsCount === 'number' && engine.clientsCount >= maxSocketsPerProcess()) {
          next(new Error('Server at connection capacity'));
          return;
        }
        const token = readHandshakeToken(socket.handshake);
        const identity = await authenticateSocket(token);
        (socket as AuthedSocket).data = identity;
        next();
      } catch (err) {
        next(err instanceof Error ? err : new Error('Auth failed'));
      }
    })();
  });

  io.on('connection', (socket: Socket) => {
    const s = socket as AuthedSocket;
    const { userId, role } = s.data;
    if (!trackSocket(userId, s.id)) {
      logger.warn('[realtime] per-user socket cap exceeded', { userId, role });
      s.emit('realtime:error', { code: 'TOO_MANY_CONNECTIONS', message: 'Too many active connections for this account' });
      s.disconnect(true);
      return;
    }
    logger.info(`[realtime] connected role=${role} user=${userId} sid=${s.id}`);

    if (role === 'admin') {
      for (const room of roomsFor(s.data)) s.join(room);
      s.emit('realtime:ready', { role: 'admin', userId });
      void import('../modules/admin-inbox/admin-inbox.service')
        .then(async (inbox) => {
          const count = await inbox.unreadCount(userId);
          s.emit('notification.unread', { count });
        })
        .catch(() => undefined);
    }
    if (role === 'picker') {
      s.join(`rider:${userId}`);
      if (s.data.hubKey) {
        s.join(`hub:${s.data.hubKey}`);
        // Join every ObjectId/code alias for this hub so open-offer broadcasts
        // and order:taken withdrawals reach the rider even when the offer was
        // tagged with a different string form of the same dark store.
        void import('../modules/picker/picker.hub')
          .then(async ({ hubKeyAliases }) => {
            const aliases = await hubKeyAliases(s.data.hubKey);
            for (const key of aliases) {
              if (key) s.join(`hub:${key}`);
            }
          })
          .catch(() => undefined);
      }
      // Emit the actual workforce role ('rider' or 'picker') so the app and
      // debug panel see the correct label instead of the JWT audience name.
      const displayRole = s.data.workforceRole || role;
      s.emit('realtime:ready', { role: displayRole, userId });
    }

    // Customers follow their own orders. Workers follow orders assigned to them,
    // or an open offer at their hub. Dashboard users follow orders inside their scope.
    s.on('order:subscribe', (orderId: string) => {
      if (typeof orderId !== 'string' || !orderId) return;
      const key = orderId.trim();
      if (!key) return;
      const or: Record<string, unknown>[] = [{ orderNumber: key }];
      if (mongoose.isValidObjectId(key)) or.push({ _id: key });
      void Order.findOne({ $or: or })
        .select('_id orderNumber userId pickerId riderId offerHubKey storeId riderStage offerExpiresAt')
        .lean()
        .then(async (order) => {
          if (!order) return;
          if (role === 'customer') {
            if (!mongoose.isValidObjectId(userId) || String(order.userId || '') !== userId) return;
          } else if (role === 'picker') {
            const mine = String(order.pickerId || '') === userId || String(order.riderId || '') === userId;
            // Open hub offer — TTL only paces rebroadcast, not claimability.
            const open = !order.pickerId && order.riderStage === 'offered';
            const { DEFAULT_HUB_KEY } = await import('../modules/orders/fulfillment.service');
            const atHub =
              open &&
              Boolean(s.data.hubKey) &&
              riderMayTakeHub(s.data.hubKey || '', order.offerHubKey || null, DEFAULT_HUB_KEY);
            if (!mine && !atHub) return;
          } else if (!dashboardMayFollowOrder(s.data, order)) {
            return;
          }
          s.join(`order:${String(order._id)}`);
          if (order.orderNumber) s.join(`order:${String(order.orderNumber)}`);
        })
        .catch((err) => logger.warn('[realtime] order:subscribe rejected', { error: (err as Error).message }));
    });
    s.on('order:unsubscribe', (orderId: string) => {
      if (typeof orderId === 'string' && orderId) s.leave(`order:${orderId}`);
    });

    // Riders may only listen to their own hub (including ObjectId/code aliases).
    s.on('subscribe:hub', (hubKey: string) => {
      if (role !== 'picker' || typeof hubKey !== 'string' || !hubKey) return;
      const own = String(s.data.hubKey || '');
      if (!own) return;
      if (hubKey === own) {
        s.join(`hub:${own}`);
        return;
      }
      void import('../modules/picker/picker.hub')
        .then(async ({ hubKeyAliases }) => {
          const [ownAliases, requested] = await Promise.all([
            hubKeyAliases(own),
            hubKeyAliases(hubKey),
          ]);
          const ownSet = new Set(ownAliases);
          if (!requested.some((key) => ownSet.has(key))) return;
          for (const key of ownAliases) {
            if (key) s.join(`hub:${key}`);
          }
        })
        .catch(() => undefined);
    });

    // Application-level heartbeat — rider app sends ping, expects pong within 8s.
    s.on('ping', () => s.emit('pong'));

    // Rider live GPS push (alternative to HTTP heartbeat).
    s.on('rider:gps', async (payload: { lat: number; lng: number }) => {
      if (role !== 'picker') return;
      if (!payload || typeof payload.lat !== 'number' || typeof payload.lng !== 'number') return;
      await storeRiderPosition(userId, payload.lat, payload.lng);
      const hub = s.data.hubKey || (await riderHub(userId));
      if (hub) rememberRiderHub(userId, hub);
      emitAdmin(io, 'riders', 'rider:location', { riderId: userId, lat: payload.lat, lng: payload.lng, ts: Date.now() }, hub ? [hub] : []);
    });

    s.on('disconnect', () => {
      untrackSocket(userId, s.id);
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
      if (isAppReviewEventPayload(payload)) {
        const riderId = String(payload.pickerId || appReviewActors().riderId || '');
        if (riderId) {
          const reviewBody = { event, ...payload, ts: Date.now() };
          io.to(`rider:${riderId}`).emit(event, reviewBody);
        }
        return;
      }
      const body = { event, ...payload, ts: Date.now() };
      const hubKey = String(payload.hubKey || payload.offerHubKey || '');
      if (hubKey) io.to(`hub:${hubKey}`).emit(event, body);
      if (payload.pickerId) io.to(`rider:${String(payload.pickerId)}`).emit(event, body);
      // Alias used by the Rider App (main /socket.io connection — not /picker-socket.io).
      // INFO-02: when a rider is already assigned, emit only to their personal room.
      // Hub broadcast is for unassigned ready-for-dispatch offers. Emitting both
      // would duplicate for riders who joined hub + rider:{id}.
      if (event === EVENT_TYPES.ORDER_HANDED_OVER) {
        if (payload.pickerId) {
          io.to(`rider:${String(payload.pickerId)}`).emit('order:ready_for_dispatch', body);
        } else if (hubKey) {
          io.to(`hub:${hubKey}`).emit('order:ready_for_dispatch', body);
        }
      }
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
      if (isAppReviewEventPayload(payload)) return;
      const detail = { event, orderId: payload.orderId ? String(payload.orderId) : undefined };
      const scopes: OpsScope[] = ['alerts', 'exceptions', 'orders', 'darkstore'];
      if (
        event === EVENT_TYPES.ORDER_RIDER_ACCEPTED ||
        event === EVENT_TYPES.ORDER_OUT_FOR_DELIVERY ||
        event === EVENT_TYPES.ORDER_DISPATCHED ||
        event === EVENT_TYPES.ORDER_DELIVERED
      ) {
        scopes.push('riders');
      }
      if (event === EVENT_TYPES.INVENTORY_UPDATED || event === EVENT_TYPES.INVENTORY_LOW_STOCK) {
        scopes.push('inventory');
      }
      if (event === EVENT_TYPES.PAYMENT_SUCCEEDED || event === EVENT_TYPES.PAYMENT_FAILED) {
        scopes.push('finance');
      }
      if (
        event === EVENT_TYPES.ORDER_HHD_SCANNED ||
        event === EVENT_TYPES.ORDER_PICKED ||
        event === EVENT_TYPES.ORDER_PICKING_STARTED ||
        event === EVENT_TYPES.ORDER_HANDED_OVER
      ) {
        scopes.push('scanner', 'darkstore-floor');
      }
      for (const scope of scopes) emitOpsUpdate(scope, detail);
      publishOpsEventNotice(event, payload);
    });
  });

  bindOpsModelHooks();

  logger.info('[realtime] Socket.IO initialized');
  return io;
}

export function getIO(): IOServer | null {
  return io;
}

/** Push a customer-support chat event to every open dashboard. */
export function publishCustomerSupportChat(payload: { ticketId: string; channel?: string; from: 'customer' | 'agent' }): void {
  if (!io) return;
  // Customer tickets are network-wide records. Location-scoped roles are not in this room.
  emitAdmin(io, 'support', 'customer:chat', { ...payload, ts: Date.now() }, [], true);
  if (payload.from === 'customer') {
    void import('../modules/admin-inbox/admin-inbox.service')
      .then(({ safeNotify }) => {
        safeNotify({
          eventType: 'CUSTOMER_CHAT',
          sourceService: 'support-chat',
          entityId: payload.ticketId,
          title: 'Customer message',
          message: `Live chat ${payload.ticketId}`,
          actionUrl: '/support',
        });
      })
      .catch(() => undefined);
  }
}

/** Tell every connected dashboard to refresh coupons, promotions, banners, and analytics. */
export function publishPromotionsUpdate(payload: { section: 'coupons' | 'banners'; action: string }): void {
  if (!io) return;
  emitAdmin(io, 'catalog', 'promotions:update', { ...payload, ts: Date.now() }, [], true);
}

export type AdminNoticeKind = 'order' | 'rider' | 'picker' | 'support' | 'ops';

/** In-app (and browser) notice for every connected admin dashboard. */
export function publishAdminNotice(notice: {
  kind: AdminNoticeKind;
  title: string;
  body: string;
  href?: string;
}): void {
  if (!io) return;
  const title = notice.title.trim();
  const body = notice.body.trim();
  if (!title) return;
  emitAdmin(io, 'ops', 'admin:notice', {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    kind: notice.kind,
    title,
    body,
    href: notice.href || '/dashboard',
    ts: Date.now(),
  });
}

function noticeForOrderStatus(_status: string, _orderNumber: string): void {
  // Persisted, role-scoped inbox handles order status. This used to broadcast to every admin.
}

function publishOpsEventNotice(_event: string, _payload: Record<string, unknown>): void {
  // The admin inbox bridge persists these events for the roles and stores that may see them.
}

export type OpsScope =
  | 'exceptions'
  | 'scanner'
  | 'alerts'
  | 'stall-network'
  | 'bulk-delivery'
  | 'darkstore-floor'
  | 'orders'
  | 'darkstore'
  | 'inventory'
  | 'warehouse'
  | 'finance'
  | 'riders'
  | 'zones'
  | 'workforce'
  | 'earnings'
  | 'shifts'
  | 'support'
  | 'catalog'
  | 'audit'
  | 'analytics'
  | 'users'
  | 'user-activity'
  | 'roles';

const opsTimers = new Map<OpsScope, ReturnType<typeof setTimeout>>();

/** Scopes backed by heavy aggregations: at most one refresh per window, even under constant traffic. */
const THROTTLED_SCOPES: Partial<Record<OpsScope, number>> = { analytics: 5_000 };

/** Tell every connected dashboard to refresh one live operations panel. */
export function emitOpsUpdate(scope: OpsScope, detail: Record<string, unknown> = {}): void {
  const previous = opsTimers.get(scope);
  const throttle = THROTTLED_SCOPES[scope];
  if (previous && throttle) return;
  if (previous) clearTimeout(previous);
  opsTimers.set(
    scope,
    setTimeout(() => {
      opsTimers.delete(scope);
      void deliverOpsUpdate(scope, detail);
    }, throttle ?? 300),
  );
}

/** Location heartbeats touch only these fields; they must not refetch the directories on every ping. */
const HEARTBEAT_FIELDS = new Set(['gpsLocation', 'lastSeenAt', 'batteryLevel', 'updatedAt']);

function touchesOnlyHeartbeat(update: unknown): boolean {
  if (!update || typeof update !== 'object') return false;
  const paths: string[] = [];
  for (const [key, value] of Object.entries(update as Record<string, unknown>)) {
    if (key.startsWith('$')) {
      if (value && typeof value === 'object') paths.push(...Object.keys(value as Record<string, unknown>));
    } else {
      paths.push(key);
    }
  }
  return paths.length > 0 && paths.every((path) => HEARTBEAT_FIELDS.has(path.split('.')[0]!));
}

function watchWorkforceAccounts(schema: Schema): void {
  const fromQuery = function (this: { getUpdate?: () => unknown }) {
    if (touchesOnlyHeartbeat(this.getUpdate?.())) return;
    emitOpsUpdate('workforce');
  };
  const heartbeatSaves = new WeakSet<object>();
  schema.pre('save', function (this: { isNew: boolean; modifiedPaths: () => string[] }) {
    const changed = this.modifiedPaths();
    if (!this.isNew && changed.length && changed.every((path) => HEARTBEAT_FIELDS.has(path.split('.')[0]!))) {
      heartbeatSaves.add(this);
    }
  });
  schema.post('save', function (this: object) {
    if (heartbeatSaves.delete(this)) return;
    emitOpsUpdate('workforce');
  });
  schema.post('findOneAndUpdate', fromQuery);
  schema.post('updateOne', fromQuery);
  schema.post('updateMany', fromQuery);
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
    schema.post('deleteOne', { document: false, query: true }, fire);
    schema.post('findOneAndDelete', fire);
  };

  watch(Alert.schema, ['exceptions', 'alerts']);
  watch(NotificationHistory.schema, ['alerts']);
  watch(NotificationTemplate.schema, ['alerts']);
  watch(NotificationAutomation.schema, ['alerts']);
  watch(Order.schema, ['alerts', 'exceptions', 'orders', 'darkstore', 'riders', 'bulk-delivery', 'audit', 'analytics']);
  watch(AuditLogModel.schema, ['audit', 'user-activity']);
  watch(AdminDirectoryUser.schema, ['users']);
  watch(DashboardLoginUser.schema, ['users', 'roles']);
  watch(Role.schema, ['roles', 'users']);
  watch(RefundRequest.schema, ['audit', 'analytics']);
  watch(HHDAssignmentLog.schema, ['audit']);
  watch(WarehouseAdjustment.schema, ['audit']);
  watch(DarkstoreAdjustment.schema, ['audit']);
  watch(PickerBulkBatch.schema, ['bulk-delivery', 'riders', 'earnings']);
  watch(BulkDeliveryException.schema, ['bulk-delivery', 'exceptions']);
  watch(Vehicle.schema, ['bulk-delivery']);
  watch(Zone.schema, ['zones']);
  watch(City.schema, ['zones']);
  watch(PickerOnboardingApplication.schema, ['workforce']);
  watch(RiderApplication.schema, ['workforce']);
  watch(PickerDocument.schema, ['workforce']);
  watch(PickerActionLog.schema, ['workforce', 'audit']);
  watchWorkforceAccounts(PickerUser.schema as Schema);
  watch(PickerWithdrawalRequest.schema, ['earnings']);
  watch(WorkforcePayroll.schema, ['earnings']);
  watch(EarningRule.schema, ['earnings']);
  watch(PickerAttendance.schema, ['earnings', 'analytics']);
  watch(PickerTransaction.schema, ['earnings']);
  watch(PickerWallet.schema, ['earnings']);
  watch(ShiftTemplate.schema, ['shifts']);
  watch(PickerShift.schema, ['shifts']);
  watch(PickerShiftAssignment.schema, ['shifts', 'earnings']);
  watch(SupportTicket.schema, ['support']);
  watch(SupportTicketNote.schema, ['support']);
  watch(SupportConversation.schema, ['support']);
  watch(SupportMessage.schema, ['support']);
  watch(HHDOrder.schema, ['orders', 'darkstore', 'darkstore-floor']);
  watch(HHDCompletedOrder.schema, ['analytics']);
  watch(HHDRack.schema, ['darkstore', 'darkstore-floor']);
  watch(StagingRack.schema, ['darkstore']);
  watch(DarkStore.schema, ['darkstore']);
  watch(Product.schema, ['catalog']);
  watch(HHDScannedItem.schema, ['scanner']);
  watch(HHDAssignOrder.schema, ['scanner']);
  watch(DarkstoreDevice.schema, ['scanner']);
  watch(ProductionHSDDevice.schema, ['scanner']);
  watch(HSDDeviceIssue.schema, ['scanner']);
  watch(StoreInventory.schema, ['inventory', 'darkstore', 'analytics']);
  watch(WarehouseInventory.schema, ['inventory', 'warehouse']);
  watch(StorageLocation.schema, ['warehouse', 'inventory']);
  watch(WarehouseLocation.schema, ['warehouse']);
  watch(GRN.schema, ['warehouse']);
  watch(GoodsReceipt.schema, ['warehouse']);
  watch(StockAlert.schema, ['warehouse', 'inventory']);
  watch(InterWarehouseTransfer.schema, ['warehouse']);
  watch(WDTransferRequest.schema, ['warehouse', 'darkstore', 'analytics']);
  watch(StockTransfer.schema, ['warehouse', 'inventory']);
  watch(WarehouseAudit.schema, ['warehouse', 'inventory']);
}

// ─── Emit helpers ────────────────────────────────────────────────────────────
// These are safe to call even when Socket.IO hasn't been initialized (unit tests,
// worker processes) — they no-op instead of throwing.

async function deliverOpsUpdate(scope: OpsScope, detail: Record<string, unknown>): Promise<void> {
  if (!io) return;
  const hinted = locationHints(detail);
  const orderId = detail.orderId ? String(detail.orderId) : '';
  const fromOrder = hinted.length === 0 && orderId ? await orderLocationKeys(orderId) : [];
  emitScopedOps(io, scope, detail, [...hinted, ...fromOrder]);
}

export function emitOrderStatus(orderId: string, payload: Record<string, unknown>): void {
  if (!io) return;
  if (isAppReviewEventPayload(payload)) {
    const riderId = String(payload.pickerId || payload.riderId || appReviewActors().riderId || '');
    if (riderId) io.to(`rider:${riderId}`).emit('order:status', { orderId, ...payload, ts: Date.now() });
    return;
  }
  const body = { orderId, ...payload, ts: Date.now() };
  io.to(`order:${orderId}`).emit('order:status', body);
  const locations = locationHints(payload);
  if (locations.length === 0) {
    void orderLocationKeys(orderId).then((keys) => emitAdmin(io, 'orders', 'order:status', body, keys));
    return;
  }
  emitAdmin(io, 'orders', 'order:status', body, locations);
  const status = String(payload.status || '').trim();
  if (status) {
    noticeForOrderStatus(status, String(payload.orderNumber || orderId));
  }
}

export function emitOrderAssigned(orderId: string, riderId: string, payload: object = {}): void {
  if (!io) return;
  const body = { orderId, riderId, ...payload, ts: Date.now() };
  io.to(`rider:${riderId}`).emit('order:assigned', body);
  const locations = locationHints(payload as Record<string, unknown>);
  if (locations.length === 0) {
    void orderLocationKeys(orderId).then((keys) => emitAdmin(io, 'orders', 'order:assigned', body, keys));
    return;
  }
  emitAdmin(io, 'orders', 'order:assigned', body, locations);
}

/**
 * Broadcasts to every rider socket subscribed to a hub.
 *
 * Used for the open-offer model: one order is shown to all online riders at the
 * darkstore, and the first to accept claims it.
 */
export function emitToHubRiders(hubKey: string, event: string, payload: object): void {
  if (!io || !hubKey) return;
  const reviewPayload = payload as { isAppReviewDemo?: unknown; orderNumber?: unknown; pickerId?: unknown; riderId?: unknown };
  if (isAppReviewEventPayload(reviewPayload)) {
    const riderId = String(reviewPayload.pickerId || reviewPayload.riderId || appReviewActors().riderId || '');
    if (riderId) io.to(`rider:${riderId}`).emit(event, { ...payload, ts: Date.now() });
    return;
  }
  const body = { ...payload, ts: Date.now() };
  const server = io;
  server.to(`hub:${hubKey}`).emit(event, body);
  // Fan out to ObjectId/code aliases of the same dark store.
  void import('../modules/picker/picker.hub')
    .then(async ({ hubKeyAliases }) => {
      const aliases = await hubKeyAliases(hubKey);
      for (const key of aliases) {
        if (key && key !== hubKey) server.to(`hub:${key}`).emit(event, body);
      }
    })
    .catch(() => undefined);
}

/**
 * Tells every rider at the hub that an offer is gone, so the losing riders'
 * cards and alerts disappear instead of sitting there until they expire.
 */
export function emitOrderTaken(hubKey: string, orderId: string, takenBy: string): void {
  if (!io) return;
  const body = { orderId, takenBy, ts: Date.now() };
  if (hubKey) {
    const server = io;
    server.to(`hub:${hubKey}`).emit('order:taken', body);
    void import('../modules/picker/picker.hub')
      .then(async ({ hubKeyAliases }) => {
        const aliases = await hubKeyAliases(hubKey);
        for (const key of aliases) {
          if (key && key !== hubKey) server.to(`hub:${key}`).emit('order:taken', body);
        }
      })
      .catch(() => undefined);
  }
  emitAdmin(io, 'orders', 'order:taken', body, hubKey ? [hubKey] : []);
}

/** Personal event for one picker/rider (`rider:{id}` room, joined by every workforce socket). */
export function emitToPicker(pickerId: string, event: string, payload: object = {}): void {
  if (!io || !pickerId) return;
  io.to(`rider:${pickerId}`).emit(event, { ...payload, ts: Date.now() });
}

export function emitRiderLocation(riderId: string, lat: number, lng: number): void {
  if (!io) return;
  const body = { riderId, lat, lng, ts: Date.now() };
  void riderHub(riderId).then((hub) => emitAdmin(io, 'riders', 'rider:location', body, hub ? [hub] : []));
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

async function scanRiderPositionKeys(redis: NonNullable<ReturnType<typeof getRedisClient>>): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  const maxKeys = Math.min(10_000, Math.max(100, Number(process.env.RIDER_POS_SCAN_MAX) || 5_000));
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', prefixedScanPattern('rider:pos:*'), 'COUNT', 200);
    cursor = next;
    for (const key of batch) {
      // Logical key: MGET re-applies the client keyPrefix, and callers parse `rider:pos:<id>`.
      keys.push(stripRedisKeyPrefix(key));
      if (keys.length >= maxKeys) return keys;
    }
  } while (cursor !== '0');
  return keys;
}

export async function listActiveRiderPositions(): Promise<Array<{ riderId: string; lat: number; lng: number; ts: number }>> {
  const redis = getRedisClient();
  if (redis) {
    try {
      // SCAN instead of KEYS — KEYS blocks Redis under large keyspaces.
      const keys = await scanRiderPositionKeys(redis);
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
      logger.warn(`[realtime] redis scan failed, using memory fallback: ${(err as Error).message}`);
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

export async function closeRealtime(): Promise<void> {
  const server = io;
  io = null;
  if (!server) return;
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}
