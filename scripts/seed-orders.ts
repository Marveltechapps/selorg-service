/**
 * Seeds 10 realistic orders spread across the last 30 days.
 * Covers: multiple cities, payment methods, statuses, categories.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register scripts/seed-orders.ts
 *
 * Idempotent — skips orders whose orderNumber already exists.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error('MONGO_URI is not set in .env');

// ─── Minimal inline schema (mirrors order.model.ts) ──────────────────────────

const orderItemSchema = new mongoose.Schema(
  {
    productId:   { type: mongoose.Schema.Types.ObjectId, default: () => new mongoose.Types.ObjectId() },
    productName: { type: String, default: '' },
    quantity:    { type: Number, default: 1 },
    price:       { type: Number, default: 0 },
    taxAmount:   { type: Number, default: 0 },
    itemStatus:  { type: String, default: 'delivered' },
  },
  { _id: true },
);

const OrderSchema = new mongoose.Schema(
  {
    order_id:      { type: String, default: () => new mongoose.Types.ObjectId().toHexString() },
    id:            { type: String, default: () => new mongoose.Types.ObjectId().toHexString() },
    userId:        { type: mongoose.Schema.Types.ObjectId, default: () => new mongoose.Types.ObjectId() },
    orderNumber:   { type: String, required: true, unique: true },
    items:         [orderItemSchema],
    status:        { type: String, default: 'delivered' },
    timeline:      [{ status: String, timestamp: Date, note: String, actor: String }],
    deliveryAddress: {
      line1: String, city: String, state: String, pincode: String,
    },
    paymentMethod: {
      methodType:   { type: String, default: 'cash' },
      displayLabel: { type: String, default: '' },
      instrument:   { type: String, default: '' },
      paymentMode:  { type: String, default: '' },
    },
    paymentStatus:  { type: String, default: 'paid' },
    itemTotal:      { type: Number, default: 0 },
    totalTax:       { type: Number, default: 0 },
    deliveryFee:    { type: Number, default: 25 },
    deliveryTip:    { type: Number, default: 0 },
    discount:       { type: Number, default: 0 },
    walletDeduction:{ type: Number, default: 0 },
    onlineAmountDue:{ type: Number, default: 0 },
    walletRefundedAt:{ type: Date, default: null },
    totalBill:      { type: Number, default: 0 },
    deliveredAt:    { type: Date },
    riderId:        { type: String, default: null },
    riderPayout:    { type: Number, default: 0 },
    isPriority:     { type: Boolean, default: false },
    deliveryType:   { type: String, default: 'standard' },
    refundStatus:   { type: String, default: 'none' },
    refundAmount:   { type: Number, default: 0 },
    riderReassignmentCount: { type: Number, default: 0 },
    ratingScore:    { type: Number, default: null },
    ratingComment:  { type: String, default: '' },
    fulfillmentReleased: { type: Boolean, default: true },
    cartRestoredAt: { type: Date, default: null },
    checkoutCouponCode: { type: String, default: '' },
    cancellationReason: { type: String, default: '' },
    deliveryNotes:  { type: String, default: '' },
    totalBillGst:   { type: Number, default: 0 },
    handlingCharge: { type: Number, default: 0 },
    pricingSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    otpVerified:    { type: Boolean, default: true },
    otpAttempts:    { type: Number, default: 1 },
  },
  { timestamps: true, collection: 'orders' },
);

const Order = mongoose.models.Order || mongoose.model('Order', OrderSchema);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function daysAgo(n: number, hourOffset = 0): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(hourOffset, 0, 0, 0);
  return d;
}

function makeItems(list: { name: string; qty: number; price: number }[]) {
  return list.map((i) => ({
    productId:   new mongoose.Types.ObjectId(),
    productName: i.name,
    quantity:    i.qty,
    price:       i.price,
    taxAmount:   Math.round(i.price * i.qty * 0.05),
    itemStatus:  'delivered',
  }));
}

function totalBill(items: ReturnType<typeof makeItems>, deliveryFee = 25, discount = 0): number {
  const itemTotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
  return itemTotal + deliveryFee - discount;
}

// ─── 10 seed orders ──────────────────────────────────────────────────────────

const ORDERS = [
  {
    orderNumber: 'ORD-SEED-0001',
    status: 'delivered',
    paymentMethod: { methodType: 'upi', displayLabel: 'GPay', instrument: 'gpay', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' },
    items: makeItems([
      { name: 'Amul Milk 1L', qty: 2, price: 68 },
      { name: 'Britannia Bread', qty: 1, price: 42 },
      { name: 'Eggs (12 pack)', qty: 1, price: 96 },
    ]),
    deliveryFee: 25,
    discount: 0,
    createdAt: daysAgo(1, 9),
    deliveredAt: daysAgo(1, 10),
  },
  {
    orderNumber: 'ORD-SEED-0002',
    status: 'delivered',
    paymentMethod: { methodType: 'card', displayLabel: 'HDFC Visa ****4242', instrument: 'card', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '5 Indiranagar', city: 'Bengaluru', state: 'Karnataka', pincode: '560038' },
    items: makeItems([
      { name: 'Surf Excel 1kg', qty: 1, price: 218 },
      { name: 'Dettol Soap 3pk', qty: 2, price: 135 },
      { name: 'Colgate 200g', qty: 1, price: 88 },
    ]),
    deliveryFee: 25,
    discount: 50,
    createdAt: daysAgo(3, 14),
    deliveredAt: daysAgo(3, 15),
  },
  {
    orderNumber: 'ORD-SEED-0003',
    status: 'delivered',
    paymentMethod: { methodType: 'cash', displayLabel: 'Cash on Delivery', instrument: 'cod', paymentMode: 'cod' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '22 Koramangala 5th Block', city: 'Bengaluru', state: 'Karnataka', pincode: '560095' },
    items: makeItems([
      { name: 'Onions 1kg', qty: 2, price: 38 },
      { name: 'Tomatoes 500g', qty: 1, price: 24 },
      { name: 'Potatoes 1kg', qty: 1, price: 32 },
      { name: 'Green Chillies', qty: 1, price: 18 },
    ]),
    deliveryFee: 25,
    discount: 0,
    createdAt: daysAgo(5, 8),
    deliveredAt: daysAgo(5, 9),
  },
  {
    orderNumber: 'ORD-SEED-0004',
    status: 'cancelled',
    paymentMethod: { methodType: 'upi', displayLabel: 'PhonePe', instrument: 'phonepe', paymentMode: 'online' },
    paymentStatus: 'paid',
    cancellationReason: 'Out of stock items',
    deliveryAddress: { line1: '7 HSR Layout Sector 2', city: 'Bengaluru', state: 'Karnataka', pincode: '560102' },
    items: makeItems([
      { name: 'Maggi Noodles 4pk', qty: 3, price: 58 },
      { name: 'Lays Classic 100g', qty: 2, price: 20 },
    ]),
    deliveryFee: 25,
    discount: 0,
    createdAt: daysAgo(7, 19),
  },
  {
    orderNumber: 'ORD-SEED-0005',
    status: 'delivered',
    paymentMethod: { methodType: 'upi', displayLabel: 'GPay', instrument: 'gpay', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '14 Whitefield Main Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560066' },
    items: makeItems([
      { name: 'Chicken Breast 500g', qty: 1, price: 275 },
      { name: 'Curd 400g', qty: 2, price: 54 },
      { name: 'Paneer 200g', qty: 1, price: 98 },
    ]),
    deliveryFee: 30,
    discount: 0,
    createdAt: daysAgo(10, 12),
    deliveredAt: daysAgo(10, 13),
  },
  {
    orderNumber: 'ORD-SEED-0006',
    status: 'delivered',
    paymentMethod: { methodType: 'card', displayLabel: 'SBI Mastercard ****1111', instrument: 'card', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '3 Jayanagar 4th Block', city: 'Bengaluru', state: 'Karnataka', pincode: '560041' },
    items: makeItems([
      { name: 'Tata Salt 1kg', qty: 2, price: 26 },
      { name: 'Fortune Sunflower Oil 1L', qty: 1, price: 158 },
      { name: 'Aashirvaad Atta 5kg', qty: 1, price: 268 },
      { name: 'Toor Dal 500g', qty: 2, price: 82 },
    ]),
    deliveryFee: 25,
    discount: 30,
    createdAt: daysAgo(14, 10),
    deliveredAt: daysAgo(14, 11),
  },
  {
    orderNumber: 'ORD-SEED-0007',
    status: 'delivered',
    paymentMethod: { methodType: 'upi', displayLabel: 'Paytm', instrument: 'paytm', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '9 Electronic City Phase 1', city: 'Bengaluru', state: 'Karnataka', pincode: '560100' },
    items: makeItems([
      { name: 'Red Bull 250ml', qty: 4, price: 115 },
      { name: 'Tropicana Orange 1L', qty: 2, price: 120 },
    ]),
    deliveryFee: 25,
    discount: 0,
    createdAt: daysAgo(17, 22),
    deliveredAt: daysAgo(17, 23),
  },
  {
    orderNumber: 'ORD-SEED-0008',
    status: 'delivered',
    paymentMethod: { methodType: 'cash', displayLabel: 'Cash on Delivery', instrument: 'cod', paymentMode: 'cod' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '31 Malleshwaram 15th Cross', city: 'Bengaluru', state: 'Karnataka', pincode: '560003' },
    items: makeItems([
      { name: 'Nivea Face Wash 100ml', qty: 1, price: 175 },
      { name: 'Head & Shoulders 340ml', qty: 1, price: 299 },
      { name: 'Dove Body Lotion 250ml', qty: 1, price: 249 },
    ]),
    deliveryFee: 25,
    discount: 100,
    createdAt: daysAgo(20, 16),
    deliveredAt: daysAgo(20, 17),
  },
  {
    orderNumber: 'ORD-SEED-0009',
    status: 'delivered',
    paymentMethod: { methodType: 'upi', displayLabel: 'GPay', instrument: 'gpay', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '18 Sarjapur Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560035' },
    items: makeItems([
      { name: 'Parle-G 800g', qty: 2, price: 65 },
      { name: 'Hide & Seek 100g', qty: 3, price: 45 },
      { name: 'Amul Butter 100g', qty: 1, price: 62 },
      { name: 'Britannia Cake Rusk', qty: 1, price: 38 },
    ]),
    deliveryFee: 25,
    discount: 20,
    createdAt: daysAgo(24, 7),
    deliveredAt: daysAgo(24, 8),
  },
  {
    orderNumber: 'ORD-SEED-0010',
    status: 'delivered',
    paymentMethod: { methodType: 'card', displayLabel: 'ICICI Visa ****9999', instrument: 'card', paymentMode: 'online' },
    paymentStatus: 'paid',
    deliveryAddress: { line1: '6 Bannerghatta Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560076' },
    items: makeItems([
      { name: 'Ensure Chocolate 400g', qty: 1, price: 899 },
      { name: 'Horlicks 500g', qty: 1, price: 349 },
    ]),
    deliveryFee: 30,
    discount: 0,
    createdAt: daysAgo(28, 11),
    deliveredAt: daysAgo(28, 12),
  },
];

// ─── Run ──────────────────────────────────────────────────────────────────────

async function run() {
  await mongoose.connect(MONGO_URI!);
  console.log('✓ Connected to MongoDB\n');

  let inserted = 0;
  let skipped = 0;

  for (const o of ORDERS) {
    const exists = await Order.findOne({ orderNumber: o.orderNumber });
    if (exists) {
      console.log(`  skip   ${o.orderNumber} — already exists`);
      skipped++;
      continue;
    }

    const items = o.items;
    const itemTotal = items.reduce((s: number, i: any) => s + i.price * i.quantity, 0);
    const bill = itemTotal + o.deliveryFee - o.discount;

    const userId = new mongoose.Types.ObjectId();

    const oid = new mongoose.Types.ObjectId().toHexString();
    await Order.create({
      ...o,
      order_id: `seed-oid-${o.orderNumber}`,
      id:       `seed-id-${o.orderNumber}`,
      userId,
      itemTotal,
      totalBill: bill,
      totalTax: items.reduce((s: number, i: any) => s + i.taxAmount, 0),
      riderPayout: Math.round(o.deliveryFee * 0.7),
      timeline: [
        { status: 'pending',        timestamp: o.createdAt,      actor: 'Customer' },
        { status: 'confirmed',      timestamp: new Date(o.createdAt.getTime() + 60_000),  actor: 'System' },
        { status: 'getting-packed', timestamp: new Date(o.createdAt.getTime() + 300_000), actor: 'Picker' },
        { status: 'on-the-way',     timestamp: new Date(o.createdAt.getTime() + 600_000), actor: 'Rider' },
        ...(o.status === 'delivered'
          ? [{ status: 'delivered', timestamp: o.deliveredAt ?? o.createdAt, actor: 'Rider' }]
          : [{ status: 'cancelled', timestamp: o.createdAt, actor: 'Customer' }]),
      ],
    });

    console.log(`  insert ${o.orderNumber}  [${o.status}]  ₹${bill}  ${o.deliveryAddress.city}  (${o.paymentMethod.methodType})`);
    inserted++;
  }

  console.log(`\n✓ Done — ${inserted} inserted, ${skipped} skipped`);
  await mongoose.disconnect();
}

run().catch((err) => { console.error(err); process.exit(1); });
