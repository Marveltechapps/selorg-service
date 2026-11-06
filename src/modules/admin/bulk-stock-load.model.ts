import mongoose, { Schema } from 'mongoose';

export type BulkStockMode = 'add' | 'set';
export type BulkStockJobStatus = 'running' | 'completed' | 'failed';

export interface IBulkStockJob {
  idempotencyKey: string;
  requestHash: string;
  adminId?: string;
  mode: BulkStockMode;
  quantity: number;
  status: BulkStockJobStatus;
  productCount: number;
  storeCount: number;
  pairCount: number;
  processed: number;
  succeeded: number;
  failed: number;
  previousStockTotal: number;
  newStockTotal: number;
  failures: Array<{ storeId: string; productId: string; reason: string }>;
  error?: string;
  startedAt: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const bulkStockJobSchema = new Schema<IBulkStockJob>(
  {
    idempotencyKey: { type: String, required: true, unique: true },
    requestHash: { type: String, required: true },
    adminId: { type: String, default: '' },
    mode: { type: String, enum: ['add', 'set'], required: true },
    quantity: { type: Number, required: true, min: 1 },
    status: { type: String, enum: ['running', 'completed', 'failed'], default: 'running', index: true },
    productCount: { type: Number, default: 0 },
    storeCount: { type: Number, default: 0 },
    pairCount: { type: Number, default: 0 },
    processed: { type: Number, default: 0 },
    succeeded: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    previousStockTotal: { type: Number, default: 0 },
    newStockTotal: { type: Number, default: 0 },
    failures: {
      type: [
        new Schema(
          {
            storeId: { type: String, required: true },
            productId: { type: String, required: true },
            reason: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    error: { type: String, default: '' },
    startedAt: { type: Date, default: () => new Date() },
    finishedAt: { type: Date },
  },
  { timestamps: true, collection: 'bulk_stock_loads' },
);

bulkStockJobSchema.index({ status: 1, updatedAt: -1 });
bulkStockJobSchema.index({ adminId: 1, createdAt: -1 });

export const BulkStockJob =
  (mongoose.models.BulkStockJob as mongoose.Model<IBulkStockJob>) ||
  mongoose.model<IBulkStockJob>('BulkStockJob', bulkStockJobSchema);

export interface IStoreStockAdjustment {
  jobId: mongoose.Types.ObjectId;
  adminId: string;
  storeId: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  mode: BulkStockMode;
  quantityApplied: number;
  previousQuantity: number;
  updatedQuantity: number;
  reservedQty: number;
  createdAt: Date;
}

const storeStockAdjustmentSchema = new Schema<IStoreStockAdjustment>(
  {
    jobId: { type: Schema.Types.ObjectId, required: true, index: true },
    adminId: { type: String, default: '' },
    storeId: { type: Schema.Types.ObjectId, required: true, index: true },
    productId: { type: Schema.Types.ObjectId, required: true, index: true },
    mode: { type: String, enum: ['add', 'set'], required: true },
    quantityApplied: { type: Number, required: true },
    previousQuantity: { type: Number, required: true },
    updatedQuantity: { type: Number, required: true },
    reservedQty: { type: Number, required: true, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'store_stock_adjustments' },
);

storeStockAdjustmentSchema.index({ storeId: 1, productId: 1, createdAt: -1 });

export const StoreStockAdjustment =
  (mongoose.models.StoreStockAdjustment as mongoose.Model<IStoreStockAdjustment>) ||
  mongoose.model<IStoreStockAdjustment>('StoreStockAdjustment', storeStockAdjustmentSchema);

const bulkStockLockSchema = new Schema(
  {
    _id: { type: String },
    owner: { type: String, default: '' },
    expiresAt: { type: Date, default: () => new Date(0) },
  },
  { collection: 'bulk_stock_locks', versionKey: false },
);

export const BulkStockLock =
  (mongoose.models.BulkStockLock as mongoose.Model<{ _id: string; owner: string; expiresAt: Date }>) ||
  mongoose.model('BulkStockLock', bulkStockLockSchema);
