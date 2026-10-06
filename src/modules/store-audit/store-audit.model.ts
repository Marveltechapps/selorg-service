import mongoose, { Document, Schema } from 'mongoose';

export type StoreAuditStatus = 'in_progress' | 'submitted' | 'cancelled';

export interface IStoreAuditItem {
  inventoryId: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  name: string;
  sku: string;
  /** Store stock when the audit started. Submitting applies counted − systemQty on top of live stock. */
  systemQty: number;
  countedQty: number | null;
  /** Live stock after the variance was applied (set on submit). */
  finalQty?: number;
}

export interface IStoreAudit extends Document {
  auditId: string;
  darkStoreId: mongoose.Types.ObjectId;
  storeCode: string;
  storeName: string;
  scope: 'full' | 'selected';
  notes?: string;
  status: StoreAuditStatus;
  items: IStoreAuditItem[];
  startedBy: string;
  submittedBy?: string;
  submittedAt?: Date;
  cancelledBy?: string;
  cancelReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const itemSchema = new Schema<IStoreAuditItem>(
  {
    inventoryId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct', required: true },
    name: { type: String, default: '' },
    sku: { type: String, default: '' },
    systemQty: { type: Number, required: true, min: 0 },
    countedQty: { type: Number, default: null, min: 0 },
    finalQty: { type: Number, min: 0 },
  },
  { _id: false },
);

const storeAuditSchema = new Schema<IStoreAudit>(
  {
    auditId: { type: String, required: true, unique: true },
    darkStoreId: { type: Schema.Types.ObjectId, ref: 'DarkStore', required: true },
    storeCode: { type: String, required: true },
    storeName: { type: String, required: true },
    scope: { type: String, enum: ['full', 'selected'], required: true },
    notes: { type: String, maxlength: 500 },
    status: { type: String, enum: ['in_progress', 'submitted', 'cancelled'], default: 'in_progress' },
    items: { type: [itemSchema], default: [] },
    startedBy: { type: String, required: true },
    submittedBy: String,
    submittedAt: Date,
    cancelledBy: String,
    cancelReason: { type: String, maxlength: 300 },
  },
  { timestamps: true, collection: 'store_stock_audits' },
);

storeAuditSchema.index({ darkStoreId: 1, status: 1, createdAt: -1 });
storeAuditSchema.index({ status: 1, createdAt: -1 });
// A store can only have one count running, otherwise two submits would apply the same variance twice.
storeAuditSchema.index(
  { darkStoreId: 1 },
  { unique: true, partialFilterExpression: { status: 'in_progress' }, name: 'one_open_audit_per_store' },
);

export const StoreAudit =
  (mongoose.models.StoreAudit as mongoose.Model<IStoreAudit>) ||
  mongoose.model<IStoreAudit>('StoreAudit', storeAuditSchema);
