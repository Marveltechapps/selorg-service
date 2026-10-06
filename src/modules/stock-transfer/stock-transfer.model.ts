import mongoose, { Document, Schema } from 'mongoose';

export type StockTransferStatus = 'pending' | 'approved' | 'rejected' | 'dispatched' | 'received' | 'cancelled';

export interface IStockTransferLine {
  productId: mongoose.Types.ObjectId;
  sku: string;
  name: string;
  qty: number;
  receivedQty?: number;
}

export interface IStockTransfer extends Document {
  transferId: string;
  fromWarehouseId: mongoose.Types.ObjectId;
  fromCode: string;
  fromName: string;
  toWarehouseId: mongoose.Types.ObjectId;
  toCode: string;
  toName: string;
  priority: 'normal' | 'urgent';
  reason: string;
  status: StockTransferStatus;
  lines: IStockTransferLine[];
  requestedBy: string;
  approvedBy?: string;
  approvedAt?: Date;
  rejectedBy?: string;
  rejectedAt?: Date;
  rejectReason?: string;
  dispatchedBy?: string;
  dispatchedAt?: Date;
  vehicleNo?: string;
  receivedBy?: string;
  receivedAt?: Date;
  cancelledBy?: string;
  cancelReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IStockTransferLine>(
  {
    productId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct', required: true },
    sku: { type: String, default: '' },
    name: { type: String, default: '' },
    qty: { type: Number, required: true, min: 1 },
    receivedQty: { type: Number, min: 0 },
  },
  { _id: false },
);

const stockTransferSchema = new Schema<IStockTransfer>(
  {
    transferId: { type: String, required: true, unique: true },
    fromWarehouseId: { type: Schema.Types.ObjectId, ref: 'WarehouseLocation', required: true },
    fromCode: { type: String, required: true },
    fromName: { type: String, required: true },
    toWarehouseId: { type: Schema.Types.ObjectId, ref: 'WarehouseLocation', required: true },
    toCode: { type: String, required: true },
    toName: { type: String, required: true },
    priority: { type: String, enum: ['normal', 'urgent'], default: 'normal' },
    reason: { type: String, required: true, maxlength: 300 },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'dispatched', 'received', 'cancelled'],
      default: 'pending',
    },
    lines: { type: [lineSchema], default: [] },
    requestedBy: { type: String, required: true },
    approvedBy: String,
    approvedAt: Date,
    rejectedBy: String,
    rejectedAt: Date,
    rejectReason: { type: String, maxlength: 300 },
    dispatchedBy: String,
    dispatchedAt: Date,
    vehicleNo: String,
    receivedBy: String,
    receivedAt: Date,
    cancelledBy: String,
    cancelReason: { type: String, maxlength: 300 },
  },
  { timestamps: true, collection: 'warehouse_stock_transfers' },
);

stockTransferSchema.index({ status: 1, createdAt: -1 });
stockTransferSchema.index({ fromWarehouseId: 1, status: 1 });
stockTransferSchema.index({ toWarehouseId: 1, status: 1 });

export const StockTransfer =
  (mongoose.models.StockTransfer as mongoose.Model<IStockTransfer>) ||
  mongoose.model<IStockTransfer>('StockTransfer', stockTransferSchema);
