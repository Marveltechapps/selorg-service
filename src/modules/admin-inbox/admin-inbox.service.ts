import mongoose from 'mongoose';
import { logger } from '../../utils/logger';
import { getIO } from '../../services/realtime.service';
import { isEmailConfigured, sendTransactionalEmail } from '../../services/email.service';
import { eventDef, messageFor, titleFor } from './admin-inbox.catalog';
import { AdminNotificationPreference, AdminOpsNotification, type IAdminOpsNotification } from './admin-inbox.model';
import {
  actionUrlFor,
  buildIdempotencyKey,
  categoryMuted,
  listFilter,
  selectRecipients,
  type InboxPrefs,
  type ListQuery,
  type RecipientCandidate,
} from './admin-inbox.policy';
import { loadRecipientCandidates } from './admin-inbox.recipients';
import { resolveLocations } from '../locations/location-registry.service';
import type { Channel, OpsEventInput } from './admin-inbox.types';
import { CATEGORIES } from './admin-inbox.types';

const NORMAL_DAYS = Math.max(7, Number(process.env.ADMIN_NOTIFY_RETENTION_DAYS) || 90);
const CRITICAL_DAYS = Math.max(NORMAL_DAYS, Number(process.env.ADMIN_NOTIFY_CRITICAL_RETENTION_DAYS) || 365);

let lastSweep = 0;

export interface InboxItem {
  id: string;
  eventType: string;
  category: string;
  title: string;
  message: string;
  severity: string;
  priority: string;
  recipientUserId: string;
  recipientRole: string;
  module: string;
  entityType: string;
  entityId: string;
  orderId: string;
  storeId: string;
  warehouseId: string;
  zoneId: string;
  stallId: string;
  metadata: Record<string, unknown>;
  actionUrl: string;
  requiresAction: boolean;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
  expiresAt: string;
  deliveryStatus: string;
  sourceService: string;
}

export interface PublishResult {
  created: number;
  duplicates: number;
  skipped: string | null;
  ids: string[];
}

function retentionDays(priority: string, category: string): number {
  return priority === 'CRITICAL' || category === 'security' ? CRITICAL_DAYS : NORMAL_DAYS;
}

function present(doc: IAdminOpsNotification | Record<string, unknown>): InboxItem {
  const row = doc as IAdminOpsNotification;
  return {
    id: String(row._id),
    eventType: row.eventType,
    category: row.category,
    title: row.title,
    message: row.message,
    severity: row.severity,
    priority: row.priority,
    recipientUserId: String(row.recipientUserId),
    recipientRole: row.recipientRole || '',
    module: row.module || '',
    entityType: row.entityType || '',
    entityId: row.entityId || '',
    orderId: row.orderId || '',
    storeId: row.storeId || '',
    warehouseId: row.warehouseId || '',
    zoneId: row.zoneId || '',
    stallId: row.stallId || '',
    metadata: (row.metadata as Record<string, unknown>) || {},
    actionUrl: row.actionUrl || '',
    requiresAction: Boolean(row.requiresAction),
    isRead: Boolean(row.isRead),
    readAt: row.readAt ? new Date(row.readAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    deliveryStatus: row.deliveryStatus,
    sourceService: row.sourceService || '',
  };
}

function defaultPrefs(): InboxPrefs {
  return { toast: true, sound: false, email: false, sms: false, push: false, whatsapp: false, categories: {} };
}

async function prefsFor(userIds: string[]): Promise<Map<string, InboxPrefs>> {
  const map = new Map<string, InboxPrefs>();
  if (!userIds.length) return map;
  const docs = await AdminNotificationPreference.find({
    userId: { $in: userIds.filter((id) => mongoose.isValidObjectId(id)) },
  }).lean();
  for (const doc of docs) {
    map.set(String(doc.userId), {
      toast: doc.toast !== false,
      sound: Boolean(doc.sound),
      email: Boolean(doc.email),
      sms: Boolean(doc.sms),
      push: Boolean(doc.push),
      whatsapp: Boolean(doc.whatsapp),
      categories: (doc.categories as InboxPrefs['categories']) || {},
    });
  }
  return map;
}

function searchText(title: string, message: string, input: OpsEventInput): string {
  return [title, message, input.orderNumber, input.orderId, input.customerName, input.pickerName, input.riderName, input.eventType, input.storeId, input.status]
    .filter(Boolean)
    .join(' ')
    .slice(0, 2000);
}

async function sweepExpired(): Promise<void> {
  const now = Date.now();
  if (now - lastSweep < 60 * 60 * 1000) return;
  lastSweep = now;
  await AdminOpsNotification.deleteMany({ expiresAt: { $lte: new Date() } });
}

function roomHasSockets(userId: string): boolean {
  const io = getIO();
  if (!io) return false;
  const room = io.sockets.adapter.rooms.get(`admin-user:${userId}`);
  return Boolean(room && room.size > 0);
}

async function deliverRealtime(item: InboxItem): Promise<'realtime_sent' | 'stored' | 'realtime_failed'> {
  const io = getIO();
  if (!io) return 'stored';
  try {
    if (!roomHasSockets(item.recipientUserId)) return 'stored';
    io.to(`admin-user:${item.recipientUserId}`).emit('notification.created', {
      event: 'notification.created',
      notification: item,
    });
    const count = await AdminOpsNotification.countDocuments({
      recipientUserId: item.recipientUserId,
      isRead: false,
      archived: { $ne: true },
    });
    io.to(`admin-user:${item.recipientUserId}`).emit('notification.unread', { count });
    return 'realtime_sent';
  } catch (err) {
    logger.warn('[admin-inbox] realtime delivery failed', { id: item.id, error: (err as Error).message });
    return 'realtime_failed';
  }
}

async function deliverEmail(item: InboxItem, email: string, forced: boolean, optedIn: boolean): Promise<boolean> {
  if (!forced && !optedIn) return false;
  if (!isEmailConfigured() || !email) return false;
  const result = await sendTransactionalEmail({
    to: email,
    subject: item.title,
    text: item.message,
  });
  return Boolean(result.sent);
}

/** The order stores a Mongo id; managers are assigned the store code. Keep both so either one matches. */
async function withLocationAliases(input: OpsEventInput): Promise<OpsEventInput> {
  const hub = typeof input.metadata?.hubKey === 'string' ? input.metadata.hubKey : '';
  const refs = [input.storeId, input.warehouseId, hub].map((value) => String(value || '').trim()).filter(Boolean);
  if (!refs.length || mongoose.connection.readyState !== 1) return input;
  try {
    const locations = await resolveLocations(refs);
    const aliases = [...new Set(locations.flatMap((loc) => [loc.id, loc.code, loc.key].filter(Boolean)))];
    if (!aliases.length) return input;
    return { ...input, metadata: { ...(input.metadata || {}), locationAliases: aliases } };
  } catch (err) {
    logger.warn('[admin-inbox] location resolve failed', { error: (err as Error).message });
    return input;
  }
}

export async function publishOpsNotification(input: OpsEventInput): Promise<PublishResult> {
  const def = eventDef(input.eventType);
  if (!def) {
    logger.warn('[admin-inbox] unknown event', { eventType: input.eventType, source: input.sourceService });
    return { created: 0, duplicates: 0, skipped: 'unknown_event', ids: [] };
  }
  const entityId = String(input.entityId || input.orderId || input.stallId || '').trim();
  if (!entityId) {
    logger.warn('[admin-inbox] event missing entity', { eventType: input.eventType, source: input.sourceService });
    return { created: 0, duplicates: 0, skipped: 'missing_entity', ids: [] };
  }

  const enriched = await withLocationAliases(input);
  const candidates = await loadRecipientCandidates();
  const recipients = selectRecipients(candidates, enriched, def);
  if (!recipients.length) return { created: 0, duplicates: 0, skipped: 'no_recipients', ids: [] };

  const prefs = await prefsFor(recipients.map((r) => r.userId));
  const title = titleFor(enriched.eventType, enriched);
  const message = messageFor(enriched.eventType, enriched);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + retentionDays(def.priority, def.category) * 24 * 60 * 60 * 1000);
  const ids: string[] = [];
  let duplicates = 0;

  for (const recipient of recipients) {
    const preference = prefs.get(recipient.userId) ?? null;
    if (categoryMuted(preference, def)) continue;
    const idempotencyKey = buildIdempotencyKey({
      eventType: def.eventType,
      entityId,
      recipientUserId: recipient.userId,
      idempotencyKey: input.idempotencyKey,
      debounceMs: input.idempotencyKey ? undefined : def.debounceMs,
    });
    const channels = [...def.channels];
    try {
      const doc = await AdminOpsNotification.create({
        recipientUserId: recipient.userId,
        recipientRole: recipient.roleKey || recipient.role,
        eventType: def.eventType,
        category: def.category,
        title,
        message,
        severity: def.severity,
        priority: def.priority,
        module: def.module,
        entityType: input.entityType || def.entityType,
        entityId,
        orderId: input.orderId || '',
        storeId: input.storeId || '',
        warehouseId: input.warehouseId || '',
        zoneId: input.zoneId || '',
        stallId: input.stallId || '',
        metadata: {
          ...(enriched.metadata || {}),
          orderNumber: enriched.orderNumber || undefined,
          customerName: enriched.customerName || undefined,
          pickerName: enriched.pickerName || undefined,
          riderName: enriched.riderName || undefined,
          amount: enriched.amount,
          status: enriched.status || undefined,
        },
        actionUrl: actionUrlFor(recipient, def, enriched),
        requiresAction: def.requiresAction,
        isRead: false,
        idempotencyKey,
        sourceService: input.sourceService,
        deliveryStatus: 'stored',
        channelsAttempted: channels,
        channelsDelivered: ['in_app'],
        searchText: searchText(title, message, enriched),
        expiresAt,
      });
      const item = present(doc);
      const realtime = channels.includes('realtime') ? await deliverRealtime(item) : 'stored';
      const delivered = ['in_app'];
      if (realtime === 'realtime_sent') delivered.push('realtime');
      const critical = def.priority === 'CRITICAL' || def.severity === 'CRITICAL' || def.category === 'security';
      if (channels.includes('email')) {
        const sent = await deliverEmail(item, recipient.email, critical, Boolean(preference?.email));
        if (sent) delivered.push('email');
      }
      await AdminOpsNotification.updateOne(
        { _id: doc._id },
        {
          $set: {
            deliveryStatus: realtime,
            failureReason: realtime === 'realtime_failed' ? 'realtime_emit_failed' : null,
            channelsDelivered: delivered,
          },
        },
      );
      ids.push(item.id);
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 11000) {
        duplicates += 1;
        continue;
      }
      logger.error('[admin-inbox] persist failed', { eventType: def.eventType, error: (err as Error).message });
    }
  }

  void sweepExpired().catch((err) => logger.warn('[admin-inbox] retention sweep failed', { error: (err as Error).message }));
  return { created: ids.length, duplicates, skipped: null, ids };
}

/** Domain hooks must not fail the business transaction when the inbox is unavailable. */
export function safeNotify(input: OpsEventInput): void {
  void notifyOps(input);
}

/** Wait until the inbox row is stored. Errors are logged and swallowed. */
export async function notifyOps(input: OpsEventInput): Promise<void> {
  try {
    await publishOpsNotification(input);
  } catch (err) {
    logger.warn('[admin-inbox] publish failed', { eventType: input.eventType, error: (err as Error).message });
  }
}

function ownerFilter(userId: string, id: string): Record<string, unknown> | null {
  if (!mongoose.isValidObjectId(userId) || !mongoose.isValidObjectId(id)) return null;
  return { _id: id, recipientUserId: userId, archived: { $ne: true } };
}

export async function listInbox(userId: string, query: ListQuery, page = 1, limit = 20): Promise<{ items: InboxItem[]; total: number; page: number; limit: number; pages: number }> {
  const safeLimit = Math.min(50, Math.max(1, limit));
  const safePage = Math.max(1, page);
  const filter = listFilter(userId, query);
  const [rows, total] = await Promise.all([
    AdminOpsNotification.find(filter).sort({ createdAt: -1 }).skip((safePage - 1) * safeLimit).limit(safeLimit).lean(),
    AdminOpsNotification.countDocuments(filter),
  ]);
  return {
    items: rows.map((row) => present(row as unknown as IAdminOpsNotification)),
    total,
    page: safePage,
    limit: safeLimit,
    pages: Math.max(1, Math.ceil(total / safeLimit)),
  };
}

export async function unreadCount(userId: string): Promise<number> {
  if (!mongoose.isValidObjectId(userId)) return 0;
  return AdminOpsNotification.countDocuments({ recipientUserId: userId, isRead: false, archived: { $ne: true } });
}

export async function getInboxItem(userId: string, id: string): Promise<InboxItem | null> {
  const filter = ownerFilter(userId, id);
  if (!filter) return null;
  const doc = await AdminOpsNotification.findOne(filter).lean();
  return doc ? present(doc as unknown as IAdminOpsNotification) : null;
}

export async function setRead(userId: string, id: string, isRead: boolean): Promise<InboxItem | null> {
  const filter = ownerFilter(userId, id);
  if (!filter) return null;
  const doc = await AdminOpsNotification.findOneAndUpdate(
    filter,
    { $set: { isRead, readAt: isRead ? new Date() : null } },
    { new: true },
  ).lean();
  return doc ? present(doc as unknown as IAdminOpsNotification) : null;
}

export async function markAllRead(userId: string): Promise<number> {
  if (!mongoose.isValidObjectId(userId)) return 0;
  const result = await AdminOpsNotification.updateMany(
    { recipientUserId: userId, isRead: false, archived: { $ne: true } },
    { $set: { isRead: true, readAt: new Date() } },
  );
  return result.modifiedCount || 0;
}

export async function archiveInboxItem(userId: string, id: string): Promise<boolean> {
  const filter = ownerFilter(userId, id);
  if (!filter) return false;
  const result = await AdminOpsNotification.updateOne(filter, { $set: { archived: true, archivedAt: new Date() } });
  return result.matchedCount > 0;
}

export async function getPreferences(userId: string): Promise<InboxPrefs> {
  if (!mongoose.isValidObjectId(userId)) return defaultPrefs();
  const doc = await AdminNotificationPreference.findOne({ userId }).lean();
  if (!doc) return defaultPrefs();
  return {
    toast: doc.toast !== false,
    sound: Boolean(doc.sound),
    email: Boolean(doc.email),
    sms: Boolean(doc.sms),
    push: Boolean(doc.push),
    whatsapp: Boolean(doc.whatsapp),
    categories: (doc.categories as InboxPrefs['categories']) || {},
  };
}

export async function updatePreferences(userId: string, patch: Partial<InboxPrefs>): Promise<InboxPrefs> {
  const current = await getPreferences(userId);
  const categories = { ...current.categories };
  if (patch.categories) {
    for (const category of CATEGORIES) {
      if (typeof patch.categories[category] === 'boolean') categories[category] = patch.categories[category];
    }
  }
  const next: InboxPrefs = {
    toast: typeof patch.toast === 'boolean' ? patch.toast : current.toast,
    sound: typeof patch.sound === 'boolean' ? patch.sound : current.sound,
    email: typeof patch.email === 'boolean' ? patch.email : current.email,
    sms: typeof patch.sms === 'boolean' ? patch.sms : current.sms,
    push: typeof patch.push === 'boolean' ? patch.push : current.push,
    whatsapp: typeof patch.whatsapp === 'boolean' ? patch.whatsapp : current.whatsapp,
    categories,
  };
  await AdminNotificationPreference.findOneAndUpdate({ userId }, { $set: { userId, ...next } }, { upsert: true, new: true });
  return next;
}

export type { Channel };
