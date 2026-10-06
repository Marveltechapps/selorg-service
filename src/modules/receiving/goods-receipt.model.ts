import mongoose, { Document, Schema } from 'mongoose';

export type GoodsReceiptStatus = 'expected' | 'receiving' | 'completed' | 'rejected' | 'cancelled';

export interface IGoodsReceiptLine {
  productId: mongoose.Types.ObjectId;
  sku: string;
  name: string;
  expectedQty: number;
  receivedQty: number | null;
  acceptedQty: number | null;
  rejectedQty: number | null;
  unitCost?: number;
  batchNo?: string;
  expiryDate?: Date;
}

export interface IGoodsReceipt extends Document {
  grnNumber: string;
  warehouseId: mongoose.Types.ObjectId;
  warehouseCode: string;
  warehouseName: string;
  supplierName: string;
  invoiceNumber: string;
  poNumber?: string;
  expectedDate?: Date;
  notes?: string;
  status: GoodsReceiptStatus;
  lines: IGoodsReceiptLine[];
  createdBy: string;
  receivingStartedBy?: string;
  receivingStartedAt?: Date;
  completedBy?: string;
  completedAt?: Date;
  rejectedBy?: string;
  rejectReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IGoodsReceiptLine>(
  {
    productId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct', required: true },
    sku: { type: String, default: '' },
    name: { type: String, default: '' },
    expectedQty: { type: Number, required: true, min: 1 },
    receivedQty: { type: Number, default: null, min: 0 },
    acceptedQty: { type: Number, default: null, min: 0 },
    rejectedQty: { type: Number, default: null, min: 0 },
    unitCost: { type: Number, min: 0 },
    batchNo: { type: String, trim: true, maxlength: 40 },
    expiryDate: { type: Date },
  },
  { _id: false },
);

const goodsReceiptSchema = new Schema<IGoodsReceipt>(
  {
    grnNumber: { type: String, required: true, unique: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: 'WarehouseLocation', required: true },
    warehouseCode: { type: String, required: true },
    warehouseName: { type: String, required: true },
    supplierName: { type: String, required: true, trim: true, maxlength: 120 },
    invoiceNumber: { type: String, required: true, trim: true, maxlength: 40 },
    poNumber: { type: String, trim: true, maxlength: 40 },
    expectedDate: { type: Date },
    notes: { type: String, maxlength: 500 },
    status: {
      type: String,
      enum: ['expected', 'receiving', 'completed', 'rejected', 'cancelled'],
      default: 'expected',
    },
    lines: { type: [lineSchema], default: [] },
    createdBy: { type: String, required: true },
    receivingStartedBy: String,
    receivingStartedAt: Date,
    completedBy: String,
    completedAt: Date,
    rejectedBy: String,
    rejectReason: { type: String, maxlength: 300 },
  },
  { timestamps: true, collection: 'goods_receipts' },
);

goodsReceiptSchema.index({ warehouseId: 1, status: 1, createdAt: -1 });
goodsReceiptSchema.index({ status: 1, createdAt: -1 });
// The same supplier invoice must not be received twice.
goodsReceiptSchema.index(
  { supplierName: 1, invoiceNumber: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { status: { $in: ['expected', 'receiving', 'completed'] } }, name: 'unique_supplier_invoice' },
);

export const GoodsReceipt =
  (mongoose.models.GoodsReceipt as mongoose.Model<IGoodsReceipt>) ||
  mongoose.model<IGoodsReceipt>('GoodsReceipt', goodsReceiptSchema);
