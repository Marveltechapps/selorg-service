import mongoose, { Document, Schema } from 'mongoose';

/**
 * Schema-only port (faithful field-for-field), following the products/categories precedent:
 * this model exists so coupons.service.ts (isFirstOrderOnly / targetSegment checks) and the
 * future orders module can both reference it. Order business logic (create/checkout/status
 * transitions, orderService.js ~1719 lines) is NOT ported here — deferred to a dedicated
 * orders-module session.
 */

export type OrderStatus = 'pending' | 'confirmed' | 'getting-packed' | 'on-the-way' | 'arrived' | 'delivered' | 'cancelled';

const timelineEventSchema = new Schema(
  {
    status: { type: String, enum: ['pending', 'confirmed', 'getting-packed', 'on-the-way', 'arrived', 'delivered', 'cancelled'], required: true },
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
  discount: number;
  walletDeduction: number;
  onlineAmountDue: number;
  walletRefundedAt: Date | null;
  totalBill: number;
  pricingSnapshot: unknown;
  estimatedDelivery?: Date;
  deliveredAt?: Date;
  deliveryOtp?: string;
  otpVerified: boolean;
  otpAttempts: number;
  refundId?: mongoose.Types.ObjectId;
  refundStatus: 'none' | 'pending' | 'approved' | 'rejected' | 'processed';
  refundAmount: number;
  supportTicketId?: mongoose.Types.ObjectId;
  storeId?: mongoose.Types.ObjectId;
  riderId: string | null;
  ratingScore?: number;
  ratingComment: string;
  fulfillmentReleased: boolean;
  cartRestoredAt: Date | null;
  checkoutCouponCode: string;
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
    discount: { type: Number, default: 0 },
    walletDeduction: { type: Number, default: 0 },
    onlineAmountDue: { type: Number, default: 0 },
    walletRefundedAt: { type: Date, default: null },
    totalBill: { type: Number, required: true, default: 0 },
    pricingSnapshot: { type: Schema.Types.Mixed, default: null },
    estimatedDelivery: { type: Date },
    deliveredAt: { type: Date },
    deliveryOtp: { type: String },
    otpVerified: { type: Boolean, default: false },
    otpAttempts: { type: Number, default: 0 },
    refundId: { type: Schema.Types.ObjectId, ref: 'RefundRequest' },
    refundStatus: { type: String, enum: ['none', 'pending', 'approved', 'rejected', 'processed'], default: 'none' },
    refundAmount: { type: Number, default: 0 },
    supportTicketId: { type: Schema.Types.ObjectId, ref: 'AdminSupportTicket' },
    storeId: { type: Schema.Types.ObjectId, ref: 'Store' },
    riderId: { type: String, default: null, index: true },
    ratingScore: { type: Number, min: 1, max: 5 },
    ratingComment: { type: String, default: '' },
    fulfillmentReleased: { type: Boolean, default: false },
    cartRestoredAt: { type: Date, default: null },
    checkoutCouponCode: { type: String, default: '' },
  },
  { timestamps: true },
);

orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ orderNumber: 1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ storeId: 1, status: 1 });
orderSchema.index({ riderId: 1, status: 1 });

export const Order =
  (mongoose.models.CustomerOrder as mongoose.Model<IOrder>) || mongoose.model<IOrder>('CustomerOrder', orderSchema, 'customer_orders');
