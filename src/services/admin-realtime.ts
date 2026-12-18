import type { Server as IOServer } from 'socket.io';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { hasAnyGrant } from '../config/rbac';
import { getDefaultPermissionsForRole } from '../config/permissions';
import { parseScopeClaim } from '../modules/admin/admin-scope.service';
import { getLiveAccount, resolvePermissionsForRole, sameRole } from '../modules/admin/rbac.service';
import { identifiersForKeys } from '../modules/locations/location-registry.service';
import { Order } from '../modules/orders/order.model';
import { PickerUser } from '../modules/picker/picker.models';
import type { AdminScope } from '../types/express';
import { getAdminJwtSecret, tokenBlocklist } from '../utils/auth';
import { logger } from '../utils/logger';

export type SocketRole = 'customer' | 'picker' | 'admin';

export interface RealtimeIdentity {
  userId: string;
  role: SocketRole;
  workforceRole?: string;
  hubKey?: string;
  permissions: string[];
  scope?: AdminScope;
  /** Lowercased store and warehouse ids/codes this location-scoped user may see. */
  locationKeys: string[];
}

export type AdminTopic = 'support' | 'orders' | 'riders' | 'fleet' | 'ops' | 'catalog' | 'finance' | 'warehouse';

const FOREIGN_AUDIENCES = new Set(['picker']);

const LOCATION_FIELDS = [
  'storeId',
  'store_id',
  'storeCode',
  'store_code',
  'hubKey',
  'offerHubKey',
  'warehouseKey',
  'darkStoreId',
  'locationKey',
];

interface TopicRule {
  room: AdminTopic;
  modules: string[];
  /** Location-scoped users get a room per store/warehouse. Catalog and finance stay network-wide. */
  scoped: boolean;
  locationType: 'darkstore' | 'warehouse' | 'any';
}

const TOPICS: TopicRule[] = [
  { room: 'support', modules: ['support', 'rider-support', 'picker-support'], scoped: true, locationType: 'darkstore' },
  { room: 'orders', modules: ['orders', 'ds-orders', 'deliveries', 'picking'], scoped: true, locationType: 'darkstore' },
  { room: 'riders', modules: ['riders', 'deliveries', 'bd-track', 'bd-ops'], scoped: true, locationType: 'darkstore' },
  { room: 'fleet', modules: ['deliveries', 'bd-track', 'bd-ops', 'riders', 'vehicles'], scoped: true, locationType: 'darkstore' },
  { room: 'ops', modules: ['dashboard', 'orders', 'ds-orders', 'exceptions', 'scanner', 'store-inv', 'wh', 'wh-inv', 'inbound'], scoped: true, locationType: 'any' },
  { room: 'catalog', modules: ['catalog', 'promotions', 'categories'], scoped: false, locationType: 'any' },
  { room: 'finance', modules: ['payments', 'returns'], scoped: false, locationType: 'any' },
  { room: 'warehouse', modules: ['wh', 'wh-inv', 'wh-products', 'inbound', 'wh-create'], scoped: true, locationType: 'warehouse' },
];

const ORDER_FOLLOW_MODULES = ['orders', 'ds-orders', 'deliveries', 'support', 'rider-support', 'picker-support'];

let ioRef: IOServer | null = null;
const hubCache = new Map<string, { at: number; hub: string }>();

export function bindRealtimeServer(server: IOServer | null): void {
  ioRef = server;
}

export function normKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

export function readHandshakeToken(handshake: {
  auth?: { token?: unknown };
  query?: { token?: unknown };
  headers?: { cookie?: unknown };
}): string {
  const cookie = String(handshake.headers?.cookie || '');
  const session = cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('selorg_admin_token='));
  const cookieToken = session ? decodeURIComponent(session.slice('selorg_admin_token='.length)) : '';
  const queryToken = Array.isArray(handshake.query?.token) ? handshake.query?.token[0] : handshake.query?.token;
  return String(handshake.auth?.token || queryToken || cookieToken || '');
}

function verifyToken(token: string): jwt.JwtPayload | null {
  const secrets: string[] = [];
  try {
    secrets.push(getAdminJwtSecret());
  } catch {
    if (process.env.JWT_SECRET) secrets.push(process.env.JWT_SECRET);
  }
  const picker = process.env.PICKER_JWT_SECRET;
  if (picker && !secrets.includes(picker)) secrets.push(picker);
  const customer = process.env.CUSTOMER_JWT_SECRET;
  if (customer && !secrets.includes(customer)) secrets.push(customer);
  for (const secret of secrets) {
    try {
      return jwt.verify(token, secret) as jwt.JwtPayload;
    } catch {
      // try the next secret
    }
  }
  return null;
}

function audienceList(payload: jwt.JwtPayload): string[] {
  if (!payload.aud) return [];
  return ([] as string[]).concat(payload.aud as string | string[]);
}

function isWorkforce(payload: jwt.JwtPayload): boolean {
  const rawRole = String(payload.role || '').toLowerCase();
  const workforce = String(payload.workforceRole || '').toLowerCase();
  return (
    audienceList(payload).some((aud) => FOREIGN_AUDIENCES.has(aud)) ||
    Boolean(payload.sid) ||
    rawRole === 'picker' ||
    (rawRole === 'rider' && !payload.email) ||
    workforce === 'picker' ||
    workforce === 'rider'
  );
}

function isCustomer(payload: jwt.JwtPayload): boolean {
  const typ = String(payload.typ || payload.tokenType || '').toLowerCase();
  const role = String(payload.role || payload.roleId || '').toLowerCase();
  if (typ === 'customer' || role === 'customer') return true;
  return !payload.email && !role && !!(payload.sub || payload.phoneNumber) && !payload.userId && !payload.id;
}

function emptyScope(): AdminScope {
  return { mode: 'location', types: [], warehouseKeys: [], storeIds: [], primary: null };
}

async function expandLocationKeys(scope: AdminScope): Promise<string[]> {
  if (scope.mode === 'global') return [];
  const raw = [...scope.storeIds, ...scope.warehouseKeys].map(normKey).filter(Boolean);
  if (raw.length === 0 || mongoose.connection.readyState !== 1) return raw;
  try {
    const { ids, values } = await identifiersForKeys(raw);
    return [...new Set([...raw, ...ids, ...values].map(normKey).filter(Boolean))];
  } catch (err) {
    logger.warn('[realtime] location key expansion failed', { error: (err as Error).message });
    return raw;
  }
}

async function workforceIdentity(payload: jwt.JwtPayload): Promise<RealtimeIdentity> {
  const userId = String(payload.sub || payload.userId || payload.id || '');
  if (!userId) throw new Error('Invalid token: no user id');
  let hubKey = '';
  if (mongoose.isValidObjectId(userId) && mongoose.connection.readyState === 1) {
    const user = (await PickerUser.findById(userId).select('status currentLocationId workforceRole').lean()) as {
      status?: string;
      currentLocationId?: string;
    } | null;
    if (!user || (user.status && user.status !== 'ACTIVE')) {
      throw new Error('Auth failed: account inactive');
    }
    hubKey = String(user.currentLocationId || '');
    // Collapse ObjectId / code aliases so hub-room joins match offer broadcasts
    // (offers are tagged with the canonical store code, e.g. DS-Adyar-01).
    if (hubKey) {
      try {
        const { resolveWarehouseKey } = await import('../modules/picker/picker.hub');
        hubKey =
          (await resolveWarehouseKey(hubKey, { fallbackToDefault: false })) || hubKey;
      } catch {
        // Keep the raw location id if the hub registry is unavailable.
      }
      hubCache.set(userId, { at: Date.now(), hub: hubKey });
    }
  }
  return {
    userId,
    role: 'picker',
    workforceRole: String(payload.workforceRole || ''),
    hubKey,
    permissions: [],
    locationKeys: [],
  };
}

async function dashboardIdentity(payload: jwt.JwtPayload): Promise<RealtimeIdentity> {
  if (audienceList(payload).some((aud) => FOREIGN_AUDIENCES.has(aud))) {
    throw new Error('Auth failed: wrong audience');
  }
  const typ = String(payload.typ || payload.tokenType || '').toLowerCase();
  const claimRole = String(payload.role || payload.roleId || '').toLowerCase();
  if (typ === 'picker' || claimRole === 'picker' || claimRole === 'workforce_picker' || (payload.sid && !payload.email)) {
    throw new Error('Auth failed: wrong audience');
  }
  if (isCustomer(payload)) throw new Error('Auth failed: wrong audience');

  const userId = String(payload.userId || payload.id || '');
  if (!userId) throw new Error('Invalid token: no user id');

  const account = await getLiveAccount(userId);
  if (account === null) throw new Error('Auth failed: account removed');
  if (account && !account.active) throw new Error('Auth failed: account inactive');
  const tokenCustomRoleId = payload.customRoleId ? String(payload.customRoleId) : '';
  if (account && (!sameRole(account.role, payload.role as string) || (account.customRoleId ?? '') !== tokenCustomRoleId)) {
    throw new Error('Auth failed: role changed');
  }
  if (account?.scopeFp && typeof payload.scopeFp === 'string' && payload.scopeFp !== account.scopeFp) {
    throw new Error('Auth failed: scope changed');
  }

  let tokenPermissions: string[] = Array.isArray(payload.permissions) ? [...(payload.permissions as string[])] : [];
  if (tokenPermissions.length === 0) tokenPermissions = getDefaultPermissionsForRole(String(payload.role || payload.roleId || ''));
  const permissions = resolvePermissionsForRole(payload.role as string, tokenPermissions, tokenCustomRoleId || null);
  const scope = parseScopeClaim(payload.scope) ?? emptyScope();
  return {
    userId,
    role: 'admin',
    permissions,
    scope,
    locationKeys: await expandLocationKeys(scope),
  };
}

/** Same revocation, audience, role and scope checks the dashboard HTTP guard uses. */
export async function authenticateSocket(token: string): Promise<RealtimeIdentity> {
  if (!token) throw new Error('Missing auth token');
  if (await tokenBlocklist.has(token)) throw new Error('Auth failed: token revoked');
  const payload = verifyToken(token);
  if (!payload) throw new Error('Auth failed: invalid token');
  if (isWorkforce(payload)) return workforceIdentity(payload);
  if (isCustomer(payload)) {
    const userId = String(payload.sub || '');
    if (!userId) throw new Error('Invalid token: no user id');
    return { userId, role: 'customer', permissions: [], locationKeys: [] };
  }
  return dashboardIdentity(payload);
}

export function roomsFor(identity: RealtimeIdentity): string[] {
  if (identity.role !== 'admin') return [];
  const rooms = [`admin-user:${identity.userId}`];
  const global = identity.scope?.mode === 'global';
  const keys = identity.locationKeys.length
    ? identity.locationKeys
    : [...(identity.scope?.storeIds ?? []), ...(identity.scope?.warehouseKeys ?? [])].map(normKey).filter(Boolean);
  let scopedOps = false;

  for (const topic of TOPICS) {
    if (!hasAnyGrant(identity.permissions, topic.modules, 'view')) continue;
    if (global) {
      rooms.push(`admin:${topic.room}`);
      continue;
    }
    if (!topic.scoped || keys.length === 0) continue;
    scopedOps = scopedOps || topic.room === 'ops';
    for (const key of keys) {
      if (topic.locationType !== 'warehouse') rooms.push(`admin:${topic.room}:store:${key}`);
      if (topic.locationType !== 'darkstore') rooms.push(`admin:${topic.room}:warehouse:${key}`);
    }
  }
  if (!global && scopedOps && keys.length > 0) rooms.push('admin:ops:refresh');
  return [...new Set(rooms)];
}

export function locationHints(detail: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const field of LOCATION_FIELDS) {
    const value = normKey(detail[field]);
    if (value && value !== 'undefined' && value !== 'null') out.push(value);
  }
  return out;
}

export function dashboardMayFollowOrder(
  identity: RealtimeIdentity,
  order: { offerHubKey?: unknown; storeId?: unknown },
): boolean {
  if (identity.role !== 'admin') return false;
  if (!hasAnyGrant(identity.permissions, ORDER_FOLLOW_MODULES, 'view')) return false;
  if (identity.scope?.mode === 'global') return true;
  const keys = new Set(identity.locationKeys.map(normKey));
  if (keys.size === 0) return false;
  return [order.offerHubKey, order.storeId].some((value) => keys.has(normKey(value)));
}

export function emitAdmin(
  io: IOServer | null,
  topic: AdminTopic,
  event: string,
  payload: unknown,
  locations?: Array<string | null | undefined>,
  networkOnly = false,
): void {
  if (!io) return;
  io.to(`admin:${topic}`).emit(event, payload);
  if (networkOnly) return;
  const seen = new Set<string>();
  for (const raw of locations ?? []) {
    const key = normKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    io.to(`admin:${topic}:store:${key}`).emit(event, payload);
    io.to(`admin:${topic}:warehouse:${key}`).emit(event, payload);
  }
}

export function emitScopedOps(io: IOServer | null, scope: string, detail: Record<string, unknown>, locations: string[]): void {
  if (!io) return;
  const full = { scope, ...detail, ts: Date.now() };
  io.to('admin:ops').emit('ops:update', full);
  io.to('admin:ops:refresh').emit('ops:update', { scope, ts: Date.now() });
  const seen = new Set<string>();
  for (const raw of locations) {
    const key = normKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    io.to(`admin:ops:store:${key}`).emit('ops:update', full);
    io.to(`admin:ops:warehouse:${key}`).emit('ops:update', full);
  }
}

export async function orderLocationKeys(orderId: string): Promise<string[]> {
  if (!orderId || mongoose.connection.readyState !== 1) return [];
  const or: Record<string, unknown>[] = [{ orderNumber: orderId }];
  if (mongoose.isValidObjectId(orderId)) or.push({ _id: orderId });
  try {
    const order = await Order.findOne({ $or: or }).select('offerHubKey storeId').lean();
    if (!order) return [];
    return [order.offerHubKey, order.storeId].map(normKey).filter((value) => value && value !== 'undefined' && value !== 'null');
  } catch (err) {
    logger.warn('[realtime] order location lookup failed', { error: (err as Error).message });
    return [];
  }
}

export async function riderHub(riderId: string): Promise<string> {
  if (!riderId) return '';
  const hit = hubCache.get(riderId);
  if (hit && Date.now() - hit.at < 30_000) return hit.hub;
  let hub = '';
  if (mongoose.isValidObjectId(riderId) && mongoose.connection.readyState === 1) {
    try {
      const user = (await PickerUser.findById(riderId).select('currentLocationId').lean()) as { currentLocationId?: string } | null;
      hub = String(user?.currentLocationId || '');
    } catch (err) {
      logger.warn('[realtime] rider hub lookup failed', { error: (err as Error).message });
    }
  }
  hubCache.set(riderId, { at: Date.now(), hub });
  return hub;
}

export function rememberRiderHub(riderId: string, hub: string): void {
  if (riderId && hub) hubCache.set(riderId, { at: Date.now(), hub });
}

/** Drop every dashboard socket for this login. A reconnect is refused once the token is revoked or the role changed. */
export function disconnectDashboardUser(userId: string): void {
  if (!userId || !ioRef) return;
  ioRef.in(`admin-user:${userId}`).disconnectSockets(true);
}

export async function disconnectDashboardEmail(email: string): Promise<void> {
  if (!email || mongoose.connection.readyState !== 1) return;
  const { DashboardLoginUser } = await import('../modules/admin/admin-login.model');
  const login = await DashboardLoginUser.findOne({ email: email.toLowerCase() }).select('_id').lean();
  if (login) disconnectDashboardUser(String(login._id));
}
