export const SEVERITIES = ['INFO', 'SUCCESS', 'WARNING', 'ERROR', 'CRITICAL', 'ACTION_REQUIRED'] as const;
export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'CRITICAL'] as const;
export const CATEGORIES = [
  'orders',
  'payments',
  'riders',
  'pickers',
  'customers',
  'inventory',
  'system',
  'security',
  'catalog',
  'stalls',
  'delivery',
  'workforce',
] as const;
export const CHANNELS = ['in_app', 'realtime', 'email', 'push', 'sms', 'whatsapp'] as const;

export type Severity = (typeof SEVERITIES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type InboxCategory = (typeof CATEGORIES)[number];
export type Channel = (typeof CHANNELS)[number];

/** Facts taken from a real domain event. Templates only interpolate these fields. */
export interface OpsEventInput {
  eventType: string;
  sourceService: string;
  entityId?: string;
  entityType?: string;
  orderId?: string;
  orderNumber?: string;
  storeId?: string;
  warehouseId?: string;
  zoneId?: string;
  stallId?: string;
  subjectUserId?: string;
  subjectEmail?: string;
  customerName?: string;
  pickerName?: string;
  riderName?: string;
  amount?: number;
  status?: string;
  title?: string;
  message?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
  /** Stable id for this occurrence. Recipient id is appended so each inbox row is unique. */
  idempotencyKey?: string;
}

export interface EventDef {
  eventType: string;
  category: InboxCategory;
  /** Recipient must have `view` on at least one of these existing RBAC modules. */
  modules: readonly string[];
  severity: Severity;
  priority: Priority;
  requiresAction: boolean;
  channels: readonly Channel[];
  /** Collapse repeats inside this window (online/offline flaps). */
  debounceMs?: number;
  /** `security` reaches global holders of the modules, plus the subject account. */
  audience: 'scoped' | 'security';
  includeSubject: boolean;
  entityType: string;
  module: string;
}
