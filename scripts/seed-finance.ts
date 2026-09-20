/**
 * Seeds finance data: customer payments + refund requests.
 * Usage: npx ts-node -r tsconfig-paths/register scripts/seed-finance.ts
 * Idempotent — skips if data already exists.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error('MONGO_URI is not set in .env');

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000);
}
function id() { return new mongoose.Types.ObjectId(); }

// ─── CustomerPayment schema ───────────────────────────────────────────────────
const CustomerPaymentSchema = new mongoose.Schema({
  customerId:    { type: String },
  customerName:  { type: String },
  customerEmail: { type: String },
  orderId:       { type: String },
  orderNumber:   { type: String },
  amount:        { type: Number },
  currency:      { type: String, default: 'INR' },
  methodType:    { type: String },
  status:        { type: String },
  gatewayRef:    { type: String },
  entityId:      { type: String },
}, { timestamps: true });
const CustomerPayment = mongoose.models.CustomerPayment
  || mongoose.model('CustomerPayment', CustomerPaymentSchema);

// ─── RefundRequest schema ─────────────────────────────────────────────────────
const RefundRequestSchema = new mongoose.Schema({
  orderId:       { type: mongoose.Schema.Types.Mixed },
  orderNumber:   { type: String, default: '' },
  customerId:    { type: mongoose.Schema.Types.Mixed },
  customerName:  { type: String },
  customerEmail: { type: String },
  customerPhone: { type: String, default: '' },
  reason:        { type: String },
  amount:        { type: Number },
  status: {
    type: String,
    enum: ['pending','approved','rejected','processed','escalated','completed'],
    default: 'pending',
  },
  channel:       { type: String, default: 'customer_support' },
  approvedBy:    { type: String },
  rejectedBy:    { type: String },
  rejectionReason:{ type: String },
  completedAt:   { type: Date },
  entityId:      { type: String },
}, { timestamps: true, collection: 'finance_refund_requests' });
const RefundRequest = mongoose.models.FinanceRefundRequest
  || mongoose.model('FinanceRefundRequest', RefundRequestSchema, 'finance_refund_requests');

// ─── Seed data ────────────────────────────────────────────────────────────────

const CUSTOMERS = [
  { name: 'Priya Sharma',   email: 'priya.sharma@example.com',   phone: '9876543210' },
  { name: 'Rahul Mehta',    email: 'rahul.mehta@example.com',    phone: '9876543211' },
  { name: 'Anita Patel',    email: 'anita.patel@example.com',    phone: '9876543212' },
  { name: 'Suresh Kumar',   email: 'suresh.kumar@example.com',   phone: '9876543213' },
  { name: 'Divya Nair',     email: 'divya.nair@example.com',     phone: '9876543214' },
  { name: 'Karthik Rajan',  email: 'karthik.rajan@example.com',  phone: '9876543215' },
  { name: 'Meera Iyer',     email: 'meera.iyer@example.com',     phone: '9876543216' },
  { name: 'Arun Krishnan',  email: 'arun.krishnan@example.com',  phone: '9876543217' },
];

const PAYMENT_METHODS = ['upi','card','cod','upi','card','upi','cod','card'];
const ORDER_NUMS = [
  'ORD-2001','ORD-2002','ORD-2003','ORD-2004',
  'ORD-2005','ORD-2006','ORD-2007','ORD-2008',
];
const AMOUNTS = [549, 1280, 328, 875, 2199, 468, 634, 1050];

const REFUND_REASONS = [
  'Wrong item delivered',
  'Item damaged on arrival',
  'Late delivery — order cancelled',
  'Partial delivery — missing items',
  'Quality not as expected',
  'Duplicate order placed by mistake',
];
const REFUND_STATUSES: Array<'pending'|'approved'|'completed'|'rejected'> = [
  'pending','pending','approved','completed','pending','rejected','approved','completed',
];

async function run() {
  await mongoose.connect(MONGO_URI!);
  console.log('✓ Connected to MongoDB\n');

  // Customer Payments
  const payCount = await CustomerPayment.countDocuments({ orderNumber: { $in: ORDER_NUMS } });
  if (payCount === 0) {
    const payments = CUSTOMERS.map((c, i) => ({
      customerId:   String(id()),
      customerName: c.name,
      customerEmail:c.email,
      orderId:      String(id()),
      orderNumber:  ORDER_NUMS[i],
      amount:       AMOUNTS[i],
      currency:     'INR',
      methodType:   PAYMENT_METHODS[i],
      status:       i === 3 ? 'failed' : 'success',
      gatewayRef:   `GW-${1000 + i}`,
      createdAt:    daysAgo(i * 3 + 1),
    }));
    await CustomerPayment.insertMany(payments);
    console.log(`  ✓ Inserted ${payments.length} customer payments`);
  } else {
    console.log(`  skip  customer payments — already exist`);
  }

  // Refund Requests
  const refCount = await RefundRequest.countDocuments({ orderNumber: { $in: ORDER_NUMS.map(o => o + '-R') } });
  if (refCount === 0) {
    const refunds = CUSTOMERS.slice(0, 6).map((c, i) => ({
      orderId:      id(),
      orderNumber:  ORDER_NUMS[i] + '-R',
      customerId:   id(),
      customerName: c.name,
      customerEmail:c.email,
      customerPhone:c.phone,
      reason:       REFUND_REASONS[i % REFUND_REASONS.length],
      amount:       Math.round(AMOUNTS[i] * 0.8),
      status:       REFUND_STATUSES[i],
      channel:      i % 2 === 0 ? 'customer_support' : 'self_service',
      approvedBy:   REFUND_STATUSES[i] === 'approved' || REFUND_STATUSES[i] === 'completed' ? 'Admin' : undefined,
      completedAt:  REFUND_STATUSES[i] === 'completed' ? daysAgo(1) : undefined,
      createdAt:    daysAgo(i * 2 + 1),
    }));
    await RefundRequest.insertMany(refunds);
    console.log(`  ✓ Inserted ${refunds.length} refund requests`);
  } else {
    console.log(`  skip  refund requests — already exist`);
  }

  console.log('\n✓ Finance seed complete');
  await mongoose.disconnect();
}

run().catch(err => { console.error(err); process.exit(1); });
