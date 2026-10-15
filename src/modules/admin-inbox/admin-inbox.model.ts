import mongoose, { Schema, Document, Types } from 'mongoose';
import { CATEGORIES, CHANNELS, PRIORITIES, SEVERITIES } from './admin-inbox.types';

export interface IAdminOpsNotification extends Document {
  recipientUserId: Types.ObjectId;
  recipientRole: string;
  eventType: string;
  category: string;
  title: string;
  message: string;
  severity: string;
  priority: string;
  module: string;
  entityType: string;
  entityId: string;
  orderId?: string;
  storeId?: string;
  warehouseId?: string;
  zoneId?: string;
  stallId?: string;
  metadata: Record<string, unknown>;
  actionUrl?: string;
  requiresAction: boolean;
  isRead: boolean;
  readAt?: Date | null;
  archived: boolean;
  archivedAt?: Date | null;
  idempotencyKey: string;
  sourceService: string;
  deliveryStatus: 'stored' | 'realtime_sent' | 'realtime_failed';
  failureReason?: string | null;
  channelsAttempted: string[];
  channelsDelivered: string[];
  searchText: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

const schema = new Schema<IAdminOpsNotification>(
  {
    recipientUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    recipientRole: { type: String, default: '' },
    eventType: { type: String, required: true },
    category: { type: String, enum: CATEGORIES, required: true },
    title: { type: String, required: true },
    message: { type: String, default: '' },
    severity: { type: String, enum: SEVERITIES, required: true },
    priority: { type: String, enum: PRIORITIES, required: true },
    module: { type: String, default: '' },
    entityType: { type: String, default: '' },
    entityId: { type: String, default: '' },
    orderId: { type: String, default: '' },
    storeId: { type: String, default: '' },
    warehouseId: { type: String, default: '' },
    zoneId: { type: String, default: '' },
    stallId: { type: String, default: '' },
    metadata: { type: Schema.Types.Mixed, default: {} },
    actionUrl: { type: String, default: '' },
    requiresAction: { type: Boolean, default: false },
    isRead: { type: Boolean, default: false },
    readAt: { type: Date, default: null },
    archived: { type: Boolean, default: false },
    archivedAt: { type: Date, default: null },
    idempotencyKey: { type: String, required: true },
    sourceService: { type: String, default: '' },
    deliveryStatus: { type: String, enum: ['stored', 'realtime_sent', 'realtime_failed'], default: 'stored' },
    failureReason: { type: String, default: null },
    channelsAttempted: [{ type: String, enum: CHANNELS }],
    channelsDelivered: [{ type: String }],
    searchText: { type: String, default: '' },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ idempotencyKey: 1 }, { unique: true });
schema.index({ recipientUserId: 1, archived: 1, createdAt: -1 });
schema.index({ recipientUserId: 1, isRead: 1, archived: 1 });
schema.index({ recipientUserId: 1, category: 1, createdAt: -1 });
schema.index({ recipientUserId: 1, orderId: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AdminOpsNotification =
  (mongoose.models.AdminOpsNotification as mongoose.Model<IAdminOpsNotification>) ||
  mongoose.model<IAdminOpsNotification>('AdminOpsNotification', schema, 'admin_ops_notifications');

export interface IAdminNotificationPreference extends Document {
  userId: Types.ObjectId;
  toast: boolean;
  sound: boolean;
  email: boolean;
  sms: boolean;
  push: boolean;
  whatsapp: boolean;
  categories: Record<string, boolean>;
}

const prefSchema = new Schema<IAdminNotificationPreference>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    toast: { type: Boolean, default: true },
    sound: { type: Boolean, default: false },
    email: { type: Boolean, default: false },
    sms: { type: Boolean, default: false },
    push: { type: Boolean, default: false },
    whatsapp: { type: Boolean, default: false },
    categories: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

export const AdminNotificationPreference =
  (mongoose.models.AdminNotificationPreference as mongoose.Model<IAdminNotificationPreference>) ||
  mongoose.model<IAdminNotificationPreference>('AdminNotificationPreference', prefSchema, 'admin_notification_preferences');
