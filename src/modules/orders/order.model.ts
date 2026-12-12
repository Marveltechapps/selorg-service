import mongoose, { Document, Schema } from 'mongoose';

/**
 * Schema-only port (faithful field-for-field), following the products/categories precedent:
 * this model exists so coupons.service.ts (isFirstOrderOnly / targetSegment checks) and the
 * future orders module can both reference it. Order business logic (create/checkout/status
 * transitions, orderService.js ~1719 lines) is NOT ported here — deferred to a dedicated
 * orders-module session.
 */

export type OrderStatus = 'pending' | 'confirmed' | 'getting-packed' | 'on-the-way' | 'arrived' | 'delivered' | 'cancelled';

/**
 * Last-mile stage of the assigned rider, tracked alongside `status`.
 * `accepted` / `at_store` have no customer-status equivalent; pickup maps to `on-the-way`.
 * A rider cancel, or the 2-hour delivery window expiring, sets both `status` and
 * `riderStage` to `cancelled` and does not put the order back in the offer pool.
 */
export type OrderRiderStage = 'offered' | 'accepted' | 'at_store' | 'picked_up' | 'delivered' | 'cancelled';

export const ORDER_RIDER_STAGES: readonly OrderRiderStage[] = ['offered', 'accepted', 'at_store', 'picked_up', 'delivered', 'cancelled'];

/** Reason ids sent by `CancelOrderSheet`. Stored enumerated so ops can report on them. */
export const RIDER_CANCEL_REASONS = ['unreachable', 'refused', 'address', 'asked', 'vehicle', 'other'] as const;
export type RiderCancelReason = (typeof RIDER_CANCEL_REASONS)[number];

/** Reason ids sent by `BulkExceptionSheet` — deliberately a shorter list than the standard one. */
export const BULK_EXCEPTION_REASONS = ['unreachable', 'refused', 'address', 'other'] as const;
export type BulkExceptionReason = (typeof BULK_EXCEPTION_REASONS)[number];

const timelineEventSchema = new Schema(
  {
    // Rider stages are appended here alongside customer statuses so a single feed shows the
    // whole lifecycle; `status` on the order itself keeps the original customer-facing enum.
    status: {
      type: String,
      enum: [
        'pending', 'confirmed', 'getting-packed', 'on-the-way', 'arrived', 'delivered', 'cancelled',
        'accepted', 'picked_up', 'rider_cancelled', 'delivery_failed',
        // Rider reached the darkstore.
        'rider_at_store',
        // Darkstore preparation progress mirrored from the HSD device — these
        // must stay in sync with PREPARATION_STAGES in hsdSync.service.ts.
        'darkstore_awaiting_picker', 'darkstore_picking', 'darkstore_packed',
        'darkstore_ready_for_pickup', 'darkstore_handed_over',
      ],
      required: true,
    },
    timestamp: { type: Date, default: Date.now },
    note: { type: String, default: '' },
    actor: { type: String, default: '' },
  },
  { _id: false },
);

const orderItemSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct', required: true },
    productName: { type: String, default: '' },
    variantId: { type: String, default: '' },
    variantSize: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true },
    originalPrice: { type: Number },
    hsnCode: { type: String, default: '' },
    gstRate: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    image: { type: String, default: '' },
    itemStatus: { type: String, enum: ['picked', 'not_found', 'damaged', 'substituted', 'delivered', 'pending'], default: 'pending' },
    substituteProductId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct' },
    substituteProductName: { type: String, default: '' },
  },
  { _id: true },
);

export interface IOrder extends Document {
  userId: mongoose.Types.ObjectId;
  orderNumber: string;
  items: Array<Record<string, unknown>>;
  status: OrderStatus;
  timeline: Array<Record<string, unknown>>;
  cancellationReason: string;
  addressId?: mongoose.Types.ObjectId;
  deliveryAddress?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    pincode?: string;
    landmark?: string;
    latitude?: number;
    longitude?: number;
  };
  deliveryNotes: string;
  customerName: string;
  customerPhone: string;
  deliveryMode?: 'express' | 'scheduled';
  deliverySlotId?: string;
  deliverySlotLabel?: string;
  scheduledWindowStart?: Date | null;
  scheduledWindowEnd?: Date | null;
  paymentMethodId: string;
  paymentMethod: {
    methodType: 'card' | 'upi' | 'cash' | 'wallet' | 'digital';
    last4?: string;
    instrument: string;
    displayLabel: string;
    paymentMode: string;
  };
  paymentStatus: 'paid' | 'cod_pending' | 'pending' | 'failed';
  itemTotal: number;
  adjustedTotal?: number;
  totalTax: number;
  handlingCharge: number;
  deliveryFee: number;
  deliveryTip: number;
  tipSettlement?: {
    status?: 'skipped' | 'pending' | 'credited' | 'reversed';
    amount?: number;
    riderId?: mongoose.Types.ObjectId;
    referenceId?: string;
    transactionId?: mongoose.Types.ObjectId;
    settledAt?: Date;
    reversedAt?: Date;
    reason?: string;
  };
  discount: number;
  walletDeduction: number;
  onlineAmountDue: number;
  walletRefundedAt: Date | null;
  totalBill: number;
  pricingLock?: unknown;
  pricingSnapshot: unknown;
  estimatedDelivery?: Date;
  deliveredAt?: Date;
  deliveryProof?: {
    status?: 'confirmed' | 'pending_review' | 'rejected';
    reason?: string;
    latitude?: number;
    longitude?: number;
    checkedAt?: Date;
    reviewedAt?: Date | null;
    reviewedBy?: string;
    reviewNote?: string;
  };
  deliveryOtp?: string;
  otpVerified: boolean;
  otpAttempts: number;
  refundId?: mongoose.Types.ObjectId;
  refundStatus: 'none' | 'pending' | 'approved' | 'rejected' | 'processed';
  refundAmount: number;
  /** When status became cancelled (customer, rider, admin, or SYSTEM auto-cancel). */
  cancelledAt?: Date | null;
  /** Who initiated cancel: customer | rider | admin | SYSTEM. */
  cancellationSource?: string | null;
  supportTicketId?: mongoose.Types.ObjectId;
  storeId?: mongoose.Types.ObjectId;
  riderId: string | null;
  /**
   * The `PickerUser` holding this order. `riderId` remains the legacy free-string field used by
   * the ops dashboard; `pickerId` is the single indexed relation the rider app queries by.
   */
  pickerId?: mongoose.Types.ObjectId | null;
  riderStage?: OrderRiderStage | null;
  offerHubKey?: string | null;
  offerExpiresAt?: Date | null;
  /** How many times this order has been broadcast to hub riders. */
  offerRounds?: number;
  /** When the rider marked themselves present at the darkstore. */
  arrivedAtStoreAt?: Date | null;
  /** Darkstore preparation progress, mirrored from the HSD device. */
  preparationStage?: string | null;
  assignedAt?: Date | null;
  acceptedAt?: Date | null;
  /** `acceptedAt` + 2 hours. The order is cancelled when this instant passes undelivered. */
  deliveryDeadlineAt?: Date | null;
  /** Rider who held the order when it was cancelled. Used so a duplicate cancel is a no-op. */
  cancelledByRiderId?: mongoose.Types.ObjectId | null;
  pickedUpAt?: Date | null;
  riderPayout: number;
  riderEarningBreakdown?: { base?: number; distance?: number; incentive?: number };
  /** Container-stall attribution — set when the order originated from a stall conversion. */
  stallAttribution?: {
    stallId?: string;
    employeeId?: string;
    conversionId?: string;
    areaId?: string;
    attributedAt?: Date;
  } | null;
  dispatchBay?: string;
  bagCode?: string;
  distanceKm?: number;
  etaMinutes?: number;
  isPriority: boolean;
  slaDeadline?: Date | null;
  deliveryType: 'standard' | 'bulk';
  bulkBatchId?: string | null;
  /** Bulk orders hold their units in StoreInventory.reservedQty from creation until cancel or pick. */
  bulkStockReserved?: boolean;
  /** B2B bulk orders held back from batching and assignment. */
  bulkHold?: { reason: string; note: string; by: string; at: Date } | null;
  /** Admin B2C bulk-order workflow. Present only when deliveryType is bulk. */
  adminFulfillment?: {
    stage?: number;
    paymentLabel?: string;
    slot?: string;
    contactEmail?: string;
    displayName?: string;
    pickerName?: string;
    riderName?: string;
    addressText?: string;
  };
  podPhotoId?: mongoose.Types.ObjectId | null;
  riderCancellationReason?: RiderCancelReason | BulkExceptionReason | null;
  riderCancellationNote?: string;
  riderCancelledAt?: Date | null;
  riderReassignmentCount: number;
  codCollectedAmount?: number | null;
  deliveryFailedAt?: Date | null;
  ratingScore?: number;
  ratingComment: string;
  fulfillmentReleased: boolean;
  /** Set once, when picked units are taken out of stock. Stops a later delivery from reducing stock again. */
  stockConsumedAt?: Date | null;
  /** Set once, when this order's reserved units are returned to the store. */
  inventoryReleasedAt?: Date | null;
  cartRestoredAt: Date | null;
  checkoutCouponCode: string;
  /** App Store / Play Store review order. Excluded from live lists, finance, stock, and SMS. */
  isAppReviewDemo?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const orderSchema = new Schema<IOrder>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', required: true },
    orderNumber: { type: String, required: true, unique: true },
    items: [orderItemSchema],
    status: { type: String, enum: ['pending', 'confirmed', 'getting-packed', 'on-the-way', 'arrived', 'delivered', 'cancelled'], default: 'pending' },
    timeline: [timelineEventSchema],
    cancellationReason: { type: String, default: '' },
    cancelledAt: { type: Date, default: null, index: true },
    cancellationSource: { type: String, default: null, index: true },
    addressId: { type: Schema.Types.ObjectId, ref: 'CustomerAddress' },
    deliveryAddress: {
      line1: String,
      line2: String,
      city: String,
      state: String,
      pincode: String,
      landmark: String,
      latitude: Number,
      longitude: Number,
    },
    deliveryNotes: { type: String, default: '' },
    customerName: { type: String, default: '' },
    customerPhone: { type: String, default: '' },
    deliveryMode: { type: String, enum: ['express', 'scheduled'], default: 'express' },
    deliverySlotId: { type: String, default: '' },
    deliverySlotLabel: { type: String, default: '' },
    scheduledWindowStart: { type: Date, default: null },
    scheduledWindowEnd: { type: Date, default: null },
    paymentMethodId: { type: String, default: '' },
    paymentMethod: {
      methodType: { type: String, enum: ['card', 'upi', 'cash', 'wallet', 'digital'], default: 'cash' },
      last4: String,
      instrument: { type: String, default: '' },
      displayLabel: { type: String, default: '' },
      paymentMode: { type: String, default: '' },
    },
    paymentStatus: { type: String, enum: ['paid', 'cod_pending', 'pending', 'failed'], default: 'pending' },
    itemTotal: { type: Number, required: true, default: 0 },
    adjustedTotal: { type: Number },
    totalTax: { type: Number, default: 0 },
    handlingCharge: { type: Number, default: 0 },
    deliveryFee: { type: Number, default: 0 },
    deliveryTip: { type: Number, default: 0 },
    tipSettlement: {
      status: { type: String, enum: ['skipped', 'pending', 'credited', 'reversed'] },
      amount: { type: Number, default: 0 },
      riderId: { type: Schema.Types.ObjectId, ref: 'PickerUser' },
      referenceId: { type: String },
      transactionId: { type: Schema.Types.ObjectId },
      settledAt: { type: Date },
      reversedAt: { type: Date },
      reason: { type: String },
    },
    discount: { type: Number, default: 0 },
    walletDeduction: { type: Number, default: 0 },
    onlineAmountDue: { type: Number, default: 0 },
    walletRefundedAt: { type: Date, default: null },
    totalBill: { type: Number, required: true, default: 0 },
    pricingLock: { type: Schema.Types.Mixed, default: null },
    pricingSnapshot: { type: Schema.Types.Mixed, default: null },
    estimatedDelivery: { type: Date },
    deliveredAt: { type: Date },
    deliveryProof: {
      status: { type: String, enum: ['confirmed', 'pending_review', 'rejected'] },
      reason: { type: String, default: '' },
      latitude: { type: Number },
      longitude: { type: Number },
      checkedAt: { type: Date },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: String, default: '' },
      reviewNote: { type: String, default: '' },
    },
    deliveryOtp: { type: String },
    otpVerified: { type: Boolean, default: false },
    otpAttempts: { type: Number, default: 0 },
    refundId: { type: Schema.Types.ObjectId, ref: 'RefundRequest' },
    refundStatus: { type: String, enum: ['none', 'pending', 'approved', 'rejected', 'processed'], default: 'none' },
    refundAmount: { type: Number, default: 0 },
    supportTicketId: { type: Schema.Types.ObjectId, ref: 'AdminSupportTicket' },
    storeId: { type: Schema.Types.ObjectId, ref: 'Store' },
    riderId: { type: String, default: null, index: true },
    pickerId: { type: Schema.Types.ObjectId, ref: 'PickerUser', default: null, index: true },
    riderStage: { type: String, enum: [...ORDER_RIDER_STAGES, null], default: null, index: true },
    offerHubKey: { type: String, default: null },
    offerExpiresAt: { type: Date, default: null },
    offerRounds: { type: Number, default: 0 },
    arrivedAtStoreAt: { type: Date, default: null },
    preparationStage: { type: String, default: null, index: true },
    assignedAt: { type: Date, default: null },
    acceptedAt: { type: Date, default: null },
    deliveryDeadlineAt: { type: Date, default: null },
    cancelledByRiderId: { type: Schema.Types.ObjectId, ref: 'PickerUser', default: null },
    pickedUpAt: { type: Date, default: null },
    riderPayout: { type: Number, default: 0 },
    riderEarningBreakdown: { base: Number, distance: Number, incentive: Number },
    stallAttribution: {
      stallId: { type: String },
      employeeId: { type: String },
      conversionId: { type: String },
      areaId: { type: String },
      attributedAt: { type: Date },
    },
    dispatchBay: { type: String },
    bagCode: { type: String },
    distanceKm: { type: Number },
    etaMinutes: { type: Number },
    isPriority: { type: Boolean, default: false },
    slaDeadline: { type: Date, default: null },
    deliveryType: { type: String, enum: ['standard', 'bulk'], default: 'standard', index: true },
    bulkStockReserved: { type: Boolean, default: false },
    bulkHold: {
      type: new Schema({ reason: String, note: String, by: String, at: Date }, { _id: false }),
      default: null,
    },
    bulkBatchId: { type: String, default: null, index: true },
    adminFulfillment: {
      stage: { type: Number, default: 0 },
      paymentLabel: { type: String, default: 'Pending' },
      slot: { type: String, default: '' },
      contactEmail: { type: String, default: '' },
      displayName: { type: String, default: '' },
      pickerName: { type: String, default: '' },
      riderName: { type: String, default: '' },
      addressText: { type: String, default: '' },
    },
    podPhotoId: { type: Schema.Types.ObjectId, ref: 'PickerPodPhoto', default: null },
    riderCancellationReason: { type: String, default: null },
    riderCancellationNote: { type: String, default: '' },
    riderCancelledAt: { type: Date, default: null },
    riderReassignmentCount: { type: Number, default: 0 },
    codCollectedAmount: { type: Number, default: null },
    deliveryFailedAt: { type: Date, default: null },
    ratingScore: { type: Number, min: 1, max: 5 },
    ratingComment: { type: String, default: '' },
    fulfillmentReleased: { type: Boolean, default: false },
    stockConsumedAt: { type: Date, default: null },
    inventoryReleasedAt: { type: Date, default: null },
    cartRestoredAt: { type: Date, default: null },
    checkoutCouponCode: { type: String, default: '' },
    isAppReviewDemo: { type: Boolean },
  },
  { timestamps: true },
);

function queryAlreadyScopesReview(filter: unknown): boolean {
  return JSON.stringify(filter ?? {}).includes('isAppReviewDemo') || JSON.stringify(filter ?? {}).includes('REV-DEMO-');
}

function isDirectDocumentId(value: unknown): boolean {
  if (value == null || typeof value !== 'object') return typeof value === 'string';
  return !Object.keys(value as object).some((key) => key.startsWith('$'));
}

function hideReviewRowsFromBroadReads(this: { getQuery: () => Record<string, unknown>; where: (clause: Record<string, unknown>) => void }): void {
  const filter = this.getQuery() || {};
  if (queryAlreadyScopesReview(filter)) return;
  if (isDirectDocumentId(filter._id) || isDirectDocumentId(filter.orderNumber)) return;
  this.where({ isAppReviewDemo: { $ne: true } });
}

orderSchema.pre('aggregate', function () {
  const pipeline = this.pipeline();
  if (JSON.stringify(pipeline).includes('isAppReviewDemo')) return;
  pipeline.unshift({ $match: { isAppReviewDemo: { $ne: true } } });
});

orderSchema.pre('find', hideReviewRowsFromBroadReads);
orderSchema.pre('findOne', hideReviewRowsFromBroadReads);
orderSchema.pre('count', hideReviewRowsFromBroadReads);
orderSchema.pre('countDocuments', hideReviewRowsFromBroadReads);
orderSchema.pre('distinct', hideReviewRowsFromBroadReads);

orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ orderNumber: 1 }, { unique: true });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ status: 1, cancellationSource: 1, cancelledAt: -1 });
orderSchema.index({ status: 1, stockConsumedAt: 1 });
orderSchema.index({ storeId: 1, status: 1 });
orderSchema.index({ riderId: 1, status: 1 });
// Rider-app access paths: "my active order", "my completed deliveries", and the hub offer pool.
orderSchema.index({ pickerId: 1, riderStage: 1 });
orderSchema.index({ riderStage: 1, status: 1, deliveryDeadlineAt: 1, acceptedAt: 1 });
orderSchema.index({ pickerId: 1, deliveredAt: -1 });
orderSchema.index({ offerHubKey: 1, riderStage: 1, status: 1 });
orderSchema.index({ 'deliveryProof.status': 1, deliveredAt: -1 });
orderSchema.index({ bagCode: 1 });

export const Order =
  (mongoose.models.CustomerOrder as mongoose.Model<IOrder>) || mongoose.model<IOrder>('CustomerOrder', orderSchema, 'customer_orders');
