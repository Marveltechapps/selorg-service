import mongoose, { Schema, Document, Types } from 'mongoose';

/** `active` / `inactive` keep their meaning for stall managers; the rest are directory lifecycle states. */
export const STALL_STATUSES = ['planned', 'setup_pending', 'active', 'temporarily_closed', 'maintenance', 'inactive'] as const;
export type StallStatus = (typeof STALL_STATUSES)[number];
export const STALL_DAYS = ['all_days', 'mon_sat', 'weekends'] as const;

export interface IContainerStall extends Document {
  code: string;
  name: string;
  address: string;
  status: StallStatus;
  darkStoreId: Types.ObjectId;
  darkStoreCode: string;
  darkStoreName: string;
  areaName: string;
  managerUserId?: Types.ObjectId | null;
  employeeId?: Types.ObjectId | null;
  openTime?: string;
  closeTime?: string;
  days?: (typeof STALL_DAYS)[number];
  statusReason?: string;
  closedUntil?: string | null;
  deactivatedAt?: Date | null;
  deactivatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ContainerStallSchema = new Schema<IContainerStall>(
  {
    code: { type: String, required: true, unique: true, trim: true, index: true },
    name: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    status: { type: String, enum: STALL_STATUSES, default: 'active', index: true },
    darkStoreId: { type: Schema.Types.ObjectId, ref: 'DarkStore', required: true, index: true },
    darkStoreCode: { type: String, required: true, trim: true, index: true },
    darkStoreName: { type: String, required: true, trim: true },
    areaName: { type: String, required: true, trim: true, index: true },
    managerUserId: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'StallEmployee', default: null },
    openTime: { type: String, default: '10:00' },
    closeTime: { type: String, default: '19:00' },
    days: { type: String, enum: STALL_DAYS, default: 'all_days' },
    statusReason: { type: String, default: '' },
    closedUntil: { type: String, default: null },
    deactivatedAt: { type: Date, default: null },
    deactivatedBy: { type: String, default: '' },
  },
  { timestamps: true },
);

ContainerStallSchema.index({ darkStoreId: 1, status: 1 });
ContainerStallSchema.index({ employeeId: 1 }, { unique: true, partialFilterExpression: { employeeId: { $type: 'objectId' } } });

export const ContainerStall =
  (mongoose.models.ContainerStall as mongoose.Model<IContainerStall>) ||
  mongoose.model<IContainerStall>('ContainerStall', ContainerStallSchema, 'container_stalls');

export interface IStallCustomerRecord extends Document {
  stallId: Types.ObjectId;
  stallCode: string;
  stallName: string;
  darkStoreId: Types.ObjectId;
  darkStoreCode: string;
  darkStoreName: string;
  areaName: string;
  managerUserId: Types.ObjectId | null;
  managerName: string;
  managerEmail: string;
  employeeId: Types.ObjectId | null;
  employeeName: string;
  source: 'stall_manager' | 'admin';
  recordedBy: string;
  customerName: string;
  phone: string;
  locality: string;
  appDownloaded: boolean;
  registered: boolean;
  orderPlaced: boolean;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
}

const StallCustomerRecordSchema = new Schema<IStallCustomerRecord>(
  {
    stallId: { type: Schema.Types.ObjectId, ref: 'ContainerStall', required: true, index: true },
    stallCode: { type: String, required: true, trim: true },
    stallName: { type: String, required: true, trim: true },
    darkStoreId: { type: Schema.Types.ObjectId, ref: 'DarkStore', required: true, index: true },
    darkStoreCode: { type: String, required: true, trim: true },
    darkStoreName: { type: String, required: true, trim: true },
    areaName: { type: String, required: true, trim: true, index: true },
    managerUserId: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null, index: true },
    managerName: { type: String, default: '', trim: true },
    managerEmail: { type: String, default: '', lowercase: true, trim: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'StallEmployee', default: null, index: true },
    employeeName: { type: String, default: '', trim: true },
    source: { type: String, enum: ['stall_manager', 'admin'], default: 'stall_manager' },
    recordedBy: { type: String, default: '', trim: true },
    customerName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    locality: { type: String, required: true, trim: true },
    appDownloaded: { type: Boolean, required: true, default: false },
    registered: { type: Boolean, default: false },
    orderPlaced: { type: Boolean, required: true, default: false },
    notes: { type: String, default: '', trim: true },
  },
  { timestamps: true },
);

StallCustomerRecordSchema.index({ stallId: 1, phone: 1 }, { unique: true });
StallCustomerRecordSchema.index({ darkStoreId: 1, createdAt: -1 });
StallCustomerRecordSchema.index({ phone: 1 });
StallCustomerRecordSchema.index({ createdAt: -1 });
StallCustomerRecordSchema.index({ managerUserId: 1, createdAt: -1 });

export const StallCustomerRecord =
  (mongoose.models.StallCustomerRecord as mongoose.Model<IStallCustomerRecord>) ||
  mongoose.model<IStallCustomerRecord>('StallCustomerRecord', StallCustomerRecordSchema, 'stall_customer_records');
