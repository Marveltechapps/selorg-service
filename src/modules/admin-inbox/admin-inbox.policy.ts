import type { AdminScope } from '../../types/express';
import { hasAnyGrant, hasGrant } from '../../config/rbac';
import { sameLocationKey } from '../admin/admin-scope.service';
import { preferredAction } from './admin-inbox.catalog';
import type { EventDef, InboxCategory, OpsEventInput } from './admin-inbox.types';

export interface RecipientCandidate {
  userId: string;
  email: string;
  name: string;
  role: string;
  roleKey: string | null;
  permissions: readonly string[];
  scope: AdminScope;
  stallIds: string[];
  zoneIds: string[];
}

export interface InboxPrefs {
  toast: boolean;
  sound: boolean;
  email: boolean;
  sms: boolean;
  push: boolean;
  whatsapp: boolean;
  /** Category key set to false mutes non-critical in-app rows. */
  categories: Partial<Record<InboxCategory, boolean>>;
}

export interface ListQuery {
  status?: string;
  category?: string;
  severity?: string;
  module?: string;
  eventType?: string;
  role?: string;
  q?: string;
  from?: string;
  to?: string;
  bucket?: string;
}

const ALWAYS_PATHS = new Set(['account', 'dashboard']);

export function isSubject(candidate: RecipientCandidate, input: OpsEventInput): boolean {
  if (input.subjectUserId && candidate.userId === input.subjectUserId) return true;
  const email = input.subjectEmail?.trim().toLowerCase();
  return Boolean(email) && candidate.email.trim().toLowerCase() === email;
}

/**
 * Location scope from the existing admin scope claim.
 * A location-bound account only matches when the event names one of their stores,
 * warehouses, or assigned stalls. Events with no location are not fanned out to them.
 */
/** Store document id, hub code, and any resolved aliases. A manager assigned `DS-01` still matches an order whose `storeId` is the store's Mongo id. */
export function locationTargets(input: OpsEventInput): string[] {
  const meta = input.metadata || {};
  const aliases = Array.isArray(meta.locationAliases) ? meta.locationAliases : [];
  const hub = typeof meta.hubKey === 'string' ? meta.hubKey : typeof meta.offerHubKey === 'string' ? meta.offerHubKey : '';
  const raw = [input.storeId, input.warehouseId, hub, ...aliases];
  const targets: string[] = [];
  for (const value of raw) {
    const text = String(value ?? '').trim();
    if (!text || targets.some((existing) => sameLocationKey(existing, text))) continue;
    targets.push(text);
  }
  return targets;
}

export function locationAllowed(candidate: RecipientCandidate, input: OpsEventInput): boolean {
  if (input.stallId && candidate.stallIds.some((id) => sameLocationKey(id, input.stallId!))) return true;
  if (candidate.scope.mode !== 'location') return true;
  const keys = [...candidate.scope.storeIds, ...candidate.scope.warehouseKeys];
  if (keys.length === 0) return false;
  const targets = locationTargets(input);
  if (targets.length === 0) return false;
  return targets.some((target) => keys.some((key) => sameLocationKey(key, target)));
}

/** Zone restriction applies only when the account actually has zone assignments. */
export function zoneAllowed(candidate: RecipientCandidate, input: OpsEventInput): boolean {
  if (!input.zoneId || candidate.zoneIds.length === 0) return true;
  return candidate.zoneIds.some((zone) => sameLocationKey(zone, input.zoneId!));
}

export function selectRecipients(candidates: readonly RecipientCandidate[], input: OpsEventInput, def: EventDef): RecipientCandidate[] {
  const seen = new Set<string>();
  const selected: RecipientCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.userId || seen.has(candidate.userId)) continue;
    const permitted = hasAnyGrant(candidate.permissions, def.modules, 'view');
    const subject = def.includeSubject && isSubject(candidate, input);
    if (def.audience === 'security') {
      const securityDesk = permitted && candidate.scope.mode === 'global';
      if (!securityDesk && !subject) continue;
    } else {
      if (!permitted) continue;
      if (!locationAllowed(candidate, input)) continue;
      if (!zoneAllowed(candidate, input)) continue;
    }
    seen.add(candidate.userId);
    selected.push(candidate);
  }
  return selected;
}

export function buildIdempotencyKey(args: {
  eventType: string;
  entityId: string;
  recipientUserId: string;
  idempotencyKey?: string;
  debounceMs?: number;
  now?: number;
}): string {
  const now = args.now ?? Date.now();
  const bucket = args.debounceMs && args.debounceMs > 0 ? `:${Math.floor(now / args.debounceMs)}` : '';
  const base = args.idempotencyKey || `${args.eventType}:${args.entityId}${bucket}`;
  return `${base}:${args.recipientUserId}`;
}

export function categoryMuted(prefs: InboxPrefs | null, def: EventDef): boolean {
  if (!prefs) return false;
  if (def.priority === 'CRITICAL' || def.severity === 'CRITICAL' || def.category === 'security') return false;
  return prefs.categories?.[def.category] === false;
}

/** Path the recipient is allowed to open. Falls back to the first granted module. */
export function actionUrlFor(candidate: RecipientCandidate, def: EventDef, input: OpsEventInput): string {
  if (def.category === 'security') {
    return hasGrant(candidate.permissions, 'audit', 'view') ? '/audit' : '/account';
  }
  const preferred = preferredAction(def, input);
  const segment = preferred.split('/').filter(Boolean)[0] || '';
  if (ALWAYS_PATHS.has(segment) || hasGrant(candidate.permissions, segment, 'view')) return preferred;
  const fallback = def.modules.find((moduleId) => hasGrant(candidate.permissions, moduleId, 'view'));
  return fallback ? `/${fallback}` : '/dashboard';
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Mongo filter for one authenticated user. Never widens to another recipient. */
export function listFilter(userId: string, query: ListQuery): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    recipientUserId: userId,
    archived: { $ne: true },
  };
  if (query.status === 'unread') filter.isRead = false;
  if (query.status === 'read') filter.isRead = true;
  if (query.bucket === 'critical' || query.severity === 'CRITICAL') {
    filter.$or = [{ priority: 'CRITICAL' }, { severity: 'CRITICAL' }];
  } else if (query.severity) filter.severity = query.severity;
  if (query.category) filter.category = query.category;
  if (query.module) filter.module = query.module;
  if (query.eventType) filter.eventType = query.eventType;
  if (query.role) filter.recipientRole = query.role;
  if (query.from || query.to) {
    const createdAt: Record<string, Date> = {};
    if (query.from) {
      const from = new Date(query.from);
      if (!Number.isNaN(from.getTime())) createdAt.$gte = from;
    }
    if (query.to) {
      const to = new Date(query.to);
      if (!Number.isNaN(to.getTime())) createdAt.$lte = to;
    }
    if (Object.keys(createdAt).length) filter.createdAt = createdAt;
  }
  const q = query.q?.trim();
  if (q) filter.searchText = { $regex: escapeRegex(q.slice(0, 120)), $options: 'i' };
  return filter;
}
