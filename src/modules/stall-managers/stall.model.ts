import mongoose, { Schema, Document, Types } from 'mongoose';

export interface IContainerStall extends Document {
  code: string;
  name: string;
  address: string;
  status: 'active' | 'inactive';
  darkStoreId: Types.ObjectId;
  darkStoreCode: string;
  darkStoreName: string;
  areaName: string;
  managerUserId?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const ContainerStallSchema = new Schema<IContainerStall>(
  {
    code: { type: String, required: true, unique: true, trim: true, index: true },
    name: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    status: { type: String, enum: ['active', 'inactive'], default: 'active', index: true },
    darkStoreId: { type: Schema.Types.ObjectId, ref: 'DarkStore', required: true, index: true },
    darkStoreCode: { type: String, required: true, trim: true, index: true },
    darkStoreName: { type: String, required: true, trim: true },
    areaName: { type: String, required: true, trim: true, index: true },
    managerUserId: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null, index: true },
  },
  { timestamps: true },
);

ContainerStallSchema.index({ darkStoreId: 1, status: 1 });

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
  managerUserId: Types.ObjectId;
  managerName: string;
  managerEmail: string;
  customerName: string;
  phone: string;
  locality: string;
  appDownloaded: boolean;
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
    managerUserId: { type: Schema.Types.ObjectId, ref: 'AdminUser', required: true, index: true },
    managerName: { type: String, required: true, trim: true },
    managerEmail: { type: String, required: true, lowercase: true, trim: true },
    customerName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    locality: { type: String, required: true, trim: true },
    appDownloaded: { type: Boolean, required: true, default: false },
    orderPlaced: { type: Boolean, required: true, default: false },
    notes: { type: String, default: '', trim: true },
  },
  { timestamps: true },
);

StallCustomerRecordSchema.index({ stallId: 1, phone: 1 }, { unique: true });
StallCustomerRecordSchema.index({ darkStoreId: 1, createdAt: -1 });
StallCustomerRecordSchema.index({ managerUserId: 1, createdAt: -1 });

export const StallCustomerRecord =
  (mongoose.models.StallCustomerRecord as mongoose.Model<IStallCustomerRecord>) ||
  mongoose.model<IStallCustomerRecord>('StallCustomerRecord', StallCustomerRecordSchema, 'stall_customer_records');
