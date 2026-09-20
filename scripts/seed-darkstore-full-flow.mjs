/**
 * Full dark store order flow seed — covers every status in the HHD pipeline.
 *
 * Creates / upserts:
 *   - 4 CustomerUsers  (real customer accounts)
 *   - 4 HHD Users      (pickers — with deviceId + lastLogin)
 *   - 8 HHD Racks
 *   - 12 HHD Orders    (all statuses)
 *   - HHD Items        (status: picked / pending)
 *   - HHD Bags, Photos
 *   - 12 Customer Orders  (linked by orderNumber ↔ HHD orderId)
 *
 * Usage:  node scripts/seed-darkstore-full-flow.mjs
 */

import 'dotenv/config';
import mongoose from 'mongoose';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error('MONGO_URI not set in .env');

// ─── Schemas ──────────────────────────────────────────────────────────────────

const CustomerUserSchema = new mongoose.Schema(
  {
    name: String,
    phoneNumber: { type: String, unique: true, sparse: true },
    email: { type: String, unique: true, sparse: true },
    isVerified: { type: Boolean, default: true },
    savedCheckoutContact: {
      fullName: String,
      phone: String,
    },
  },
  { timestamps: true, collection: 'customer_users' },
);

const CustomerOrderSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'CustomerUser' },
    orderNumber: { type: String, unique: true },
    status: { type: String, default: 'confirmed' },
    offerHubKey: String,
    storeId: mongoose.Schema.Types.ObjectId,
    items: [
      {
        productId: mongoose.Schema.Types.ObjectId,
        productName: String,
        variantSize: String,
        quantity: Number,
        price: Number,
        originalPrice: Number,
        itemStatus: { type: String, default: 'pending' },
      },
    ],
    itemTotal: { type: Number, default: 0 },
    deliveryFee: { type: Number, default: 0 },
    totalTax: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    totalBill: { type: Number, default: 0 },
    paymentMethod: {
      methodType: String,
      displayLabel: String,
    },
    deliveryAddress: {
      line1: String,
      line2: String,
      city: String,
      pincode: String,
      landmark: String,
    },
    deliveryNotes: String,
    timeline: [
      {
        status: String,
        timestamp: Date,
        note: String,
        actor: String,
      },
    ],
  },
  { timestamps: true, collection: 'customer_orders' },
);

const HHDUserSchema = new mongoose.Schema(
  {
    mobile: { type: String, unique: true, sparse: true },
    name: String,
    email: { type: String, unique: true, sparse: true },
    warehouse: String,
    darkstore: String,
    role: { type: String, enum: ['picker', 'supervisor', 'admin'], default: 'picker' },
    isActive: { type: Boolean, default: true },
    deviceId: String,
    lastLogin: Date,
    shift: {
      startTime: { type: String, default: '09:00' },
      endTime: { type: String, default: '21:00' },
      dailyTarget: { type: Number, default: 60 },
    },
    accuracyStats: {
      successfulUnits: { type: Number, default: 0 },
      misScans: { type: Number, default: 0 },
      rescans: { type: Number, default: 0 },
      substitutions: { type: Number, default: 0 },
      shortPicks: { type: Number, default: 0 },
    },
  },
  { timestamps: true, collection: 'hhd_users' },
);

const HHDOrderSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, unique: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'HHDUser', default: null },
    hubKey: { type: String, default: null },
    zone: { type: String, required: true },
    priority: { type: String, default: 'high' },
    status: { type: String, required: true },
    itemCount: { type: Number, required: true },
    lineCount: Number,
    unitCount: Number,
    bagId: String,
    rackLocation: String,
    riderName: String,
    riderId: String,
    assignedAt: Date,
    slaDueAt: Date,
    startedAt: Date,
    completedAt: Date,
    recommendedBagSize: String,
    targetRackCode: String,
    pickTimeSeconds: Number,
  },
  { timestamps: true, collection: 'hhd_orders' },
);

const HHDItemSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true },
    itemCode: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    scannedQuantity: { type: Number, default: 0 },
    category: { type: String, enum: ['Fresh', 'Snacks', 'Grocery', 'Care'] },
    status: { type: String, default: 'pending' },
    location: String,
    mrp: Number,
    packSize: String,
  },
  { timestamps: true, collection: 'hhd_items' },
);

const HHDBagSchema = new mongoose.Schema(
  {
    bagId: { type: String, required: true, unique: true },
    orderId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'HHDUser', required: true },
    status: { type: String, default: 'scanned' },
    size: String,
    sizeLabel: String,
    scannedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'hhd_bags' },
);

const HHDRackSchema = new mongoose.Schema(
  {
    rackCode: { type: String, required: true, unique: true },
    rackIdentifier: { type: String, required: true },
    slotNumber: { type: Number, required: true },
    location: { type: String, required: true },
    zone: { type: String, required: true },
    isAvailable: { type: Boolean, default: true },
    currentOrderId: String,
    riderName: String,
    assignedAt: Date,
  },
  { timestamps: true, collection: 'hhd_racks' },
);
HHDRackSchema.index({ rackIdentifier: 1, slotNumber: 1 }, { unique: true });

const HHDPhotoSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true },
    bagId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'HHDUser', required: true },
    photoUrl: { type: String, required: true },
    verified: { type: Boolean, default: false },
    verifiedAt: Date,
  },
  { timestamps: true, collection: 'hhd_photos' },
);

// ─── Register models ──────────────────────────────────────────────────────────

const CustomerUser = mongoose.model('CustomerUser', CustomerUserSchema);
const CustomerOrder = mongoose.model('CustomerOrder', CustomerOrderSchema);
const HHDUser = mongoose.model('HHDUser', HHDUserSchema);
const HHDOrder = mongoose.model('HHDOrder', HHDOrderSchema);
const HHDItem = mongoose.model('HHDItem', HHDItemSchema);
const HHDBag = mongoose.model('HHDBag', HHDBagSchema);
const HHDRack = mongoose.model('HHDRack', HHDRackSchema);
const HHDPhoto = mongoose.model('HHDPhoto', HHDPhotoSchema);

// ─── Constants ────────────────────────────────────────────────────────────────

const HUB_KEY = 'DS-Adyar-01';

const PRODUCTS = [
  { code: 'SEL-1001', name: 'Amul Gold Milk 1L',      category: 'Grocery', mrp: 68,  loc: 'Bin:A1-01', size: '1 L' },
  { code: 'SEL-1002', name: 'Organic Tomato 500g',     category: 'Fresh',   mrp: 45,  loc: 'Bin:A2-03', size: '500 g' },
  { code: 'SEL-1003', name: 'Farm Eggs 12pc',          category: 'Fresh',   mrp: 96,  loc: 'Bin:B1-02', size: '12 pcs' },
  { code: 'SEL-1004', name: 'Whole Wheat Bread',       category: 'Grocery', mrp: 55,  loc: 'Bin:A3-01', size: '400 g' },
  { code: 'SEL-1005', name: 'Curd 400g',               category: 'Grocery', mrp: 42,  loc: 'Bin:A1-04', size: '400 g' },
  { code: 'SEL-1006', name: 'Basmati Rice 5kg',        category: 'Grocery', mrp: 420, loc: 'Bin:C2-01', size: '5 kg' },
  { code: 'SEL-1007', name: 'Lays Classic 52g',        category: 'Snacks',  mrp: 20,  loc: 'Bin:B2-03', size: '52 g' },
  { code: 'SEL-1008', name: 'Ghee 500ml',              category: 'Grocery', mrp: 310, loc: 'Bin:C1-02', size: '500 ml' },
  { code: 'SEL-1009', name: 'Dove Soap 75g',           category: 'Care',    mrp: 55,  loc: 'Bin:D1-01', size: '75 g' },
  { code: 'SEL-1010', name: 'Coconut Oil 500ml',       category: 'Care',    mrp: 180, loc: 'Bin:D1-02', size: '500 ml' },
  { code: 'SEL-1011', name: 'Toor Dal 1kg',            category: 'Grocery', mrp: 130, loc: 'Bin:C2-03', size: '1 kg' },
  { code: 'SEL-1012', name: 'Paneer 200g',             category: 'Fresh',   mrp: 75,  loc: 'Bin:A1-06', size: '200 g' },
];

const DELIVERY_ADDRESSES = [
  { line1: '14, Anna Nagar East', line2: 'Near Spencer Plaza', city: 'Chennai', pincode: '600040', landmark: 'Opp. Apollo Hospital' },
  { line1: '7/3, Velachery Main Road', line2: 'Velachery', city: 'Chennai', pincode: '600042', landmark: 'Near Phoenix Mall' },
  { line1: '22A, T Nagar', line2: '2nd Cross Street', city: 'Chennai', pincode: '600017', landmark: 'Opp. Pondy Bazaar' },
  { line1: '5, Besant Nagar', line2: 'ECR Road', city: 'Chennai', pincode: '600090', landmark: 'Near Elliot\'s Beach' },
];

function pick(arr, n) {
  const shuffled = [...arr].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, n);
}

function ago(minutes) {
  return new Date(Date.now() - minutes * 60 * 1000);
}

function oid(n) { return `DS-ORD-${String(n).padStart(5, '0')}`; }
function bid(n) { return `BAG-DS-${String(n).padStart(4, '0')}`; }

// ─── Main ─────────────────────────────────────────────────────────────────────

async function run() {
  await mongoose.connect(MONGO_URI);
  console.log('Connected to MongoDB');

  // ── 1. Customer Users ──────────────────────────────────────────────────────

  console.log('\n[1/6] Seeding Customer Users...');
  const customerDefs = [
    { name: 'Anitha Rajan',    phoneNumber: '9876500001', email: 'anitha.rajan@example.com' },
    { name: 'Karthik Subbu',   phoneNumber: '9876500002', email: 'karthik.subbu@example.com' },
    { name: 'Divya Krishnan',  phoneNumber: '9876500003', email: 'divya.krishnan@example.com' },
    { name: 'Balamurugan S',   phoneNumber: '9876500004', email: 'balamurugan.s@example.com' },
  ];

  const customers = [];
  for (const def of customerDefs) {
    const cu = await CustomerUser.findOneAndUpdate(
      { phoneNumber: def.phoneNumber },
      { $set: { ...def, isVerified: true, savedCheckoutContact: { fullName: def.name, phone: def.phoneNumber } } },
      { upsert: true, new: true },
    );
    customers.push(cu);
    console.log(`  ✓ ${def.name} (${def.phoneNumber})`);
  }

  // ── 2. HHD Users ──────────────────────────────────────────────────────────

  console.log('\n[2/6] Seeding HHD Users (with deviceId + lastLogin)...');
  const userDefs = [
    {
      mobile: '9900000011', name: 'Ravi Kumar', role: 'picker',
      darkstore: 'DS-Adyar-01', email: 'ravi.hhd@selorg.test',
      deviceId: 'DEVICE-RK-2024', lastLogin: ago(30),
      accuracyStats: { successfulUnits: 142, misScans: 3, rescans: 5, substitutions: 2, shortPicks: 1 },
    },
    {
      mobile: '9900000012', name: 'Meena Sharma', role: 'picker',
      darkstore: 'DS-Adyar-01', email: 'meena.hhd@selorg.test',
      deviceId: 'DEVICE-MS-2024', lastLogin: ago(45),
      accuracyStats: { successfulUnits: 98, misScans: 1, rescans: 2, substitutions: 0, shortPicks: 0 },
    },
    {
      mobile: '9900000013', name: 'Suresh Nair', role: 'supervisor',
      darkstore: 'DS-Adyar-01', email: 'suresh.hhd@selorg.test',
      deviceId: 'DEVICE-SN-SUP', lastLogin: ago(10),
      accuracyStats: { successfulUnits: 0, misScans: 0, rescans: 0, substitutions: 0, shortPicks: 0 },
    },
    {
      mobile: '9900000014', name: 'Priya Raj', role: 'picker',
      darkstore: 'DS-Adyar-01', email: 'priya.hhd@selorg.test',
      deviceId: 'DEVICE-PR-2024', lastLogin: ago(20),
      accuracyStats: { successfulUnits: 76, misScans: 2, rescans: 4, substitutions: 1, shortPicks: 0 },
    },
  ];

  const hhdUsers = [];
  for (const def of userDefs) {
    const user = await HHDUser.findOneAndUpdate(
      { mobile: def.mobile },
      { $set: { ...def, isActive: true } },
      { upsert: true, new: true },
    );
    hhdUsers.push(user);
    console.log(`  ✓ ${def.role.padEnd(10)} ${def.name} — device: ${def.deviceId}`);
  }

  const [picker1, picker2, , picker3] = hhdUsers;

  // ── 3. HHD Racks ──────────────────────────────────────────────────────────

  console.log('\n[3/6] Seeding HHD Racks...');
  const rackDefs = [
    { rackCode: 'Rack-A1-Slot1', rackIdentifier: 'A1', slotNumber: 1, location: 'A1-Slot1', zone: 'Zone A', isAvailable: true },
    { rackCode: 'Rack-A1-Slot2', rackIdentifier: 'A1', slotNumber: 2, location: 'A1-Slot2', zone: 'Zone A', isAvailable: true },
    { rackCode: 'Rack-A1-Slot3', rackIdentifier: 'A1', slotNumber: 3, location: 'A1-Slot3', zone: 'Zone A', isAvailable: false },
    { rackCode: 'Rack-A1-Slot4', rackIdentifier: 'A1', slotNumber: 4, location: 'A1-Slot4', zone: 'Zone A', isAvailable: true },
    { rackCode: 'Rack-B1-Slot1', rackIdentifier: 'B1', slotNumber: 1, location: 'B1-Slot1', zone: 'Zone B', isAvailable: true },
    { rackCode: 'Rack-B1-Slot2', rackIdentifier: 'B1', slotNumber: 2, location: 'B1-Slot2', zone: 'Zone B', isAvailable: false },
    { rackCode: 'Rack-B1-Slot3', rackIdentifier: 'B1', slotNumber: 3, location: 'B1-Slot3', zone: 'Zone B', isAvailable: true },
    { rackCode: 'Rack-C1-Slot1', rackIdentifier: 'C1', slotNumber: 1, location: 'C1-Slot1', zone: 'Zone C', isAvailable: true },
  ];

  for (const r of rackDefs) {
    await HHDRack.findOneAndUpdate({ rackCode: r.rackCode }, { $setOnInsert: r }, { upsert: true });
    console.log(`  ✓ ${r.rackCode} — ${r.isAvailable ? 'available' : 'occupied'}`);
  }

  // ── 4. Scenarios ──────────────────────────────────────────────────────────

  console.log('\n[4/6] Seeding HHD Orders + Items + Bags + Photos...');

  const scenarios = [
    // pending
    { n: 1,  status: 'pending',        zone: 'Zone A', priority: 'urgent', picker: null,    custIdx: 0, addrIdx: 0, createdAt: ago(5) },
    { n: 2,  status: 'pending',        zone: 'Zone B', priority: 'high',   picker: null,    custIdx: 1, addrIdx: 1, createdAt: ago(3) },
    { n: 3,  status: 'pending',        zone: 'Zone A', priority: 'high',   picker: null,    custIdx: 2, addrIdx: 2, createdAt: ago(1) },
    // received
    { n: 4,  status: 'received',       zone: 'Zone A', priority: 'urgent', picker: picker1, custIdx: 3, addrIdx: 3, createdAt: ago(20), assignedAt: ago(15) },
    { n: 5,  status: 'received',       zone: 'Zone B', priority: 'high',   picker: picker2, custIdx: 0, addrIdx: 0, createdAt: ago(18), assignedAt: ago(12) },
    // picking (partial scan)
    { n: 6,  status: 'picking',        zone: 'Zone A', priority: 'high',   picker: picker1, custIdx: 1, addrIdx: 1, createdAt: ago(35), assignedAt: ago(30), startedAt: ago(28), partialScan: 3 },
    { n: 7,  status: 'picking',        zone: 'Zone C', priority: 'medium', picker: picker3, custIdx: 2, addrIdx: 2, createdAt: ago(40), assignedAt: ago(35), startedAt: ago(32), partialScan: 2 },
    // bag_scanned
    { n: 8,  status: 'bag_scanned',    zone: 'Zone B', priority: 'high',   picker: picker2, custIdx: 3, addrIdx: 3, createdAt: ago(55), assignedAt: ago(50), startedAt: ago(48), bagNum: 1, fullScan: true },
    // photo_verified
    { n: 9,  status: 'photo_verified', zone: 'Zone A', priority: 'urgent', picker: picker1, custIdx: 0, addrIdx: 0, createdAt: ago(75), assignedAt: ago(70), startedAt: ago(68), bagNum: 2, fullScan: true, photoVerified: true },
    // rack_assigned
    { n: 10, status: 'rack_assigned',  zone: 'Zone A', priority: 'high',   picker: picker1, custIdx: 1, addrIdx: 1, createdAt: ago(90), assignedAt: ago(85), startedAt: ago(82), bagNum: 3, fullScan: true, photoVerified: true, rackCode: 'Rack-A1-Slot3', riderName: 'Karthik (Rider)', riderId: 'RIDER-KT-001' },
    // handed_off
    { n: 11, status: 'handed_off',     zone: 'Zone B', priority: 'high',   picker: picker2, custIdx: 2, addrIdx: 2, createdAt: ago(120), assignedAt: ago(115), startedAt: ago(112), bagNum: 4, fullScan: true, photoVerified: true, rackCode: 'Rack-B1-Slot2', riderName: 'Arun (Rider)', riderId: 'RIDER-AR-002' },
    // completed (yesterday)
    { n: 12, status: 'completed',      zone: 'Zone C', priority: 'medium', picker: picker3, custIdx: 3, addrIdx: 3, createdAt: ago(60*26), assignedAt: ago(60*25), startedAt: ago(60*25-2), completedAt: ago(60*24), bagNum: 5, fullScan: true, photoVerified: true, rackCode: 'Rack-C1-Slot1', riderName: 'Vijay (Rider)', riderId: 'RIDER-VJ-003', pickTimeSeconds: 8 * 60 },
  ];

  const PAYMENT_METHODS = [
    { methodType: 'upi',  displayLabel: 'UPI / GPay' },
    { methodType: 'card', displayLabel: 'Credit Card' },
    { methodType: 'cash', displayLabel: 'Cash on Delivery' },
  ];

  for (const s of scenarios) {
    const products = pick(PRODUCTS, s.n <= 3 ? 4 + (s.n % 3) : 3 + (s.n % 4));
    const itemCount = products.length;
    const orderIdStr = oid(s.n);
    const customer = customers[s.custIdx];
    const address = DELIVERY_ADDRESSES[s.addrIdx];
    const payment = PAYMENT_METHODS[s.n % 3];
    const itemTotal = products.reduce((sum, p) => sum + p.mrp, 0);
    const totalBill = itemTotal + 25; // flat delivery fee

    // ── HHD Order ──
    await HHDOrder.findOneAndUpdate(
      { orderId: orderIdStr },
      {
        $set: {
          orderId: orderIdStr,
          userId: s.picker?._id ?? null,
          hubKey: HUB_KEY,
          zone: s.zone,
          priority: s.priority,
          status: s.status,
          itemCount,
          lineCount: itemCount,
          unitCount: itemCount,
          recommendedBagSize: 'M',
          bagId: s.bagNum ? bid(s.bagNum) : undefined,
          rackLocation: s.rackCode ?? undefined,
          targetRackCode: s.rackCode ?? undefined,
          riderName: s.riderName ?? undefined,
          riderId: s.riderId ?? undefined,
          assignedAt: s.assignedAt,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          pickTimeSeconds: s.pickTimeSeconds,
          slaDueAt: new Date((s.createdAt ?? new Date()).getTime() + 30 * 60 * 1000),
          createdAt: s.createdAt,
        },
      },
      { upsert: true, new: true },
    );

    // ── HHD Items ──
    await HHDItem.deleteMany({ orderId: orderIdStr });
    await HHDItem.insertMany(
      products.map((p, idx) => {
        const isScanned = s.fullScan || (s.partialScan != null && idx < s.partialScan);
        return {
          orderId: orderIdStr,
          itemCode: p.code,
          name: p.name,
          category: p.category,
          mrp: p.mrp,
          location: p.loc,
          packSize: p.size,
          quantity: 1,
          scannedQuantity: isScanned ? 1 : 0,
          // use 'picked' so the frontend green badge triggers
          status: isScanned ? 'picked' : 'pending',
        };
      }),
    );

    // ── HHD Bag ──
    if (s.bagNum && s.picker) {
      await HHDBag.findOneAndUpdate(
        { bagId: bid(s.bagNum) },
        {
          $set: {
            bagId: bid(s.bagNum),
            orderId: orderIdStr,
            userId: s.picker._id,
            status: s.photoVerified ? 'photo_taken' : 'in_use',
            size: 'M',
            sizeLabel: 'Medium',
            scannedAt: s.startedAt ?? s.createdAt,
          },
        },
        { upsert: true, new: true },
      );
    }

    // ── HHD Photo ──
    if (s.photoVerified && s.bagNum && s.picker) {
      await HHDPhoto.findOneAndUpdate(
        { orderId: orderIdStr, bagId: bid(s.bagNum) },
        {
          $set: {
            orderId: orderIdStr,
            bagId: bid(s.bagNum),
            userId: s.picker._id,
            photoUrl: `https://storage.selorg.test/hhd/photos/${orderIdStr}.jpg`,
            verified: true,
            verifiedAt: s.startedAt ? new Date(s.startedAt.getTime() + 10 * 60 * 1000) : new Date(),
          },
        },
        { upsert: true, new: true },
      );
    }

    // ── Rack occupancy ──
    if (s.rackCode) {
      const occupied = ['rack_assigned', 'handed_off'].includes(s.status);
      await HHDRack.findOneAndUpdate(
        { rackCode: s.rackCode },
        {
          $set: {
            isAvailable: !occupied,
            currentOrderId: occupied ? orderIdStr : null,
            riderName: occupied ? (s.riderName ?? null) : null,
            assignedAt: occupied ? s.startedAt : null,
          },
        },
      );
    }

    // ── Customer Order (linked by orderNumber = HHD orderId) ──
    const statusTimeline = [
      { status: 'placed',     timestamp: s.createdAt,   actor: 'customer' },
      { status: 'confirmed',  timestamp: s.createdAt,   actor: 'system' },
    ];
    if (s.assignedAt) statusTimeline.push({ status: 'picked_up',  timestamp: s.assignedAt, actor: 'picker' });
    if (s.startedAt)  statusTimeline.push({ status: 'picking',    timestamp: s.startedAt,  actor: 'picker' });
    if (s.completedAt) statusTimeline.push({ status: 'delivered', timestamp: s.completedAt, actor: 'rider' });

    await CustomerOrder.findOneAndUpdate(
      { orderNumber: orderIdStr },
      {
        $set: {
          userId: customer._id,
          orderNumber: orderIdStr,
          status: s.status === 'completed' ? 'delivered' : s.status === 'handed_off' ? 'out_for_delivery' : 'confirmed',
          offerHubKey: HUB_KEY,
          items: products.map((p) => ({
            productName: p.name,
            variantSize: p.size,
            quantity: 1,
            price: p.mrp,
            originalPrice: p.mrp,
            itemStatus: s.fullScan ? 'picked' : 'pending',
          })),
          itemTotal,
          deliveryFee: 25,
          totalTax: 0,
          discount: 0,
          totalBill,
          paymentMethod: payment,
          deliveryAddress: address,
          deliveryNotes: s.n % 3 === 0 ? 'Leave at door' : '',
          timeline: statusTimeline,
          createdAt: s.createdAt,
        },
      },
      { upsert: true, new: true },
    );

    const pickerLabel = s.picker ? s.picker.name : 'unassigned';
    const scanState = s.fullScan
      ? `${itemCount}/${itemCount} picked`
      : s.partialScan != null
        ? `${s.partialScan}/${itemCount} partial`
        : 'pending';
    console.log(`  ✓ [${s.status.padEnd(14)}] ${orderIdStr}  ${pickerLabel.padEnd(14)}  ${scanState}  → customer: ${customer.name}`);
  }

  // ── 5. Summary ────────────────────────────────────────────────────────────

  const [cuCount, coCount, orderCount, bagCount, itemCount, photoCount, rackCount, userCount] = await Promise.all([
    CustomerUser.countDocuments(),
    CustomerOrder.countDocuments(),
    HHDOrder.countDocuments(),
    HHDBag.countDocuments(),
    HHDItem.countDocuments(),
    HHDPhoto.countDocuments(),
    HHDRack.countDocuments(),
    HHDUser.countDocuments(),
  ]);

  console.log('\n─────────────────────────────────────────────────────');
  console.log('Seed complete');
  console.log(`  customer_users   : ${cuCount}`);
  console.log(`  customer_orders  : ${coCount}`);
  console.log(`  hhd_users        : ${userCount}`);
  console.log(`  hhd_racks        : ${rackCount}`);
  console.log(`  hhd_orders       : ${orderCount}`);
  console.log(`  hhd_items        : ${itemCount}`);
  console.log(`  hhd_bags         : ${bagCount}`);
  console.log(`  hhd_photos       : ${photoCount}`);
  console.log('─────────────────────────────────────────────────────');
  console.log('\nHHD test credentials (OTP login):');
  console.log('  Picker 1   : 9900000011  (DEVICE-RK-2024)');
  console.log('  Picker 2   : 9900000012  (DEVICE-MS-2024)');
  console.log('  Supervisor : 9900000013  (DEVICE-SN-SUP)');
  console.log('  Picker 3   : 9900000014  (DEVICE-PR-2024)');
  console.log('\nCustomer accounts:');
  console.log('  Anitha Rajan   : 9876500001');
  console.log('  Karthik Subbu  : 9876500002');
  console.log('  Divya Krishnan : 9876500003');
  console.log('  Balamurugan S  : 9876500004');

  await mongoose.disconnect();
  console.log('\nDisconnected. Done.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
