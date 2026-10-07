import mongoose, { Schema, type Document } from 'mongoose';

export const EXCEPTION_TYPES = ['unreachable', 'refused', 'address', 'other'] as const;
export type ExceptionType = (typeof EXCEPTION_TYPES)[number];
export const EXCEPTION_STATUSES = ['open', 'resolved', 'rescheduled'] as const;
export type ExceptionStatus = (typeof EXCEPTION_STATUSES)[number];
export const RESOLUTION_CODES = ['resolved_with_customer', 'redelivered', 'returned_to_store', 'written_off', 'other'] as const;
export type ResolutionCode = (typeof RESOLUTION_CODES)[number];

export interface IBulkDeliveryException extends Document {
  exceptionId: string;
  batchId: string;
  stopId: string;
  orderId: mongoose.Types.ObjectId;
  orderNumber: string;
  client: string;
  driverId?: string | null;
  driverName?: string;
  storeId?: string | null;
  storeCode?: string;
  type: ExceptionType;
  note: string;
  status: ExceptionStatus;
  reportedAt: Date;
  reportedBy: string;
  resolution?: { code: ResolutionCode; note: string; at: Date; by: string } | null;
  reschedule?: { deliveryDate: string; slot: string; note: string; at: Date; by: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

const BulkDeliveryExceptionSchema = new Schema<IBulkDeliveryException>(
  {
    exceptionId: { type: String, required: true, unique: true },
    batchId: { type: String, required: true, index: true },
    stopId: { type: String, required: true },
    orderId: { type: Schema.Types.ObjectId, ref: 'CustomerOrder', required: true, index: true },
    orderNumber: { type: String, default: '' },
    client: { type: String, default: '' },
    driverId: { type: String, default: null },
    driverName: { type: String, default: '' },
    storeId: { type: String, default: null, index: true },
    storeCode: { type: String, default: '' },
    type: { type: String, enum: EXCEPTION_TYPES, required: true },
    note: { type: String, default: '' },
    status: { type: String, enum: EXCEPTION_STATUSES, default: 'open', index: true },
    reportedAt: { type: Date, default: Date.now },
    reportedBy: { type: String, default: 'driver' },
    resolution: {
      type: new Schema({ code: { type: String, enum: RESOLUTION_CODES }, note: String, at: Date, by: String }, { _id: false }),
      default: null,
    },
    reschedule: {
      type: new Schema({ deliveryDate: String, slot: String, note: String, at: Date, by: String }, { _id: false }),
      default: null,
    },
  },
  { timestamps: true, collection: 'bulk_delivery_exceptions' },
);
BulkDeliveryExceptionSchema.index({ batchId: 1, stopId: 1 }, { unique: true });
BulkDeliveryExceptionSchema.index({ status: 1, reportedAt: -1 });

export const BulkDeliveryException =
  (mongoose.models.BulkDeliveryException as mongoose.Model<IBulkDeliveryException>) ||
  mongoose.model<IBulkDeliveryException>('BulkDeliveryException', BulkDeliveryExceptionSchema);
