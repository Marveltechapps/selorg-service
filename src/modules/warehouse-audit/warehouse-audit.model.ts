import mongoose, { Document, Schema } from 'mongoose';
import type { IStoreAuditItem, StoreAuditStatus } from '../store-audit/store-audit.model';

export interface IWarehouseAudit extends Document {
  auditId: string;
  warehouseId: mongoose.Types.ObjectId;
  warehouseCode: string;
  warehouseName: string;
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

const warehouseAuditSchema = new Schema<IWarehouseAudit>(
  {
    auditId: { type: String, required: true, unique: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: 'WarehouseLocation', required: true },
    warehouseCode: { type: String, required: true },
    warehouseName: { type: String, required: true },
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
  { timestamps: true, collection: 'warehouse_stock_audits' },
);

warehouseAuditSchema.index({ warehouseId: 1, status: 1, createdAt: -1 });
warehouseAuditSchema.index({ status: 1, createdAt: -1 });
// One running count per warehouse, otherwise two submits would apply the same variance twice.
warehouseAuditSchema.index(
  { warehouseId: 1 },
  { unique: true, partialFilterExpression: { status: 'in_progress' }, name: 'one_open_audit_per_warehouse' },
);

export const WarehouseAudit =
  (mongoose.models.WarehouseAudit as mongoose.Model<IWarehouseAudit>) ||
  mongoose.model<IWarehouseAudit>('WarehouseAudit', warehouseAuditSchema);
