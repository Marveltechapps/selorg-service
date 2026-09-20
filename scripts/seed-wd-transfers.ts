/**
 * Seeds Warehouse→DarkStore (WD) transfer requests across all 6 statuses.
 * Usage: npx ts-node -r tsconfig-paths/register scripts/seed-wd-transfers.ts
 * Idempotent — skips if data already exists.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error('MONGO_URI not set');

const WDItemSchema = new mongoose.Schema({
  product_id:   { type: mongoose.Schema.Types.ObjectId },
  product_name: { type: String, default: '' },
  sku:          { type: String, default: '' },
  requested_qty:{ type: Number, default: 0 },
  approved_qty: { type: Number, default: 0 },
  packed_qty:   { type: Number, default: 0 },
  received_qty: { type: Number, default: 0 },
}, { _id: false });

const WDSchema = new mongoose.Schema({
  transfer_id:   { type: String, required: true, unique: true },
  warehouse_id:  { type: mongoose.Schema.Types.ObjectId, required: true },
  dark_store_id: { type: String, required: true },
  status:        { type: String, enum: ['pending','accepted','rejected','packed','dispatched','completed'], default: 'pending' },
  items:         { type: [WDItemSchema], default: [] },
  requested_by:  { type: String, default: '' },
  accepted_by:   { type: String },
  dispatch_date: { type: Date },
  driver_name:   { type: String },
  driver_phone:  { type: String },
  vehicle_no:    { type: String },
  notes:         { type: String },
}, { timestamps: true, collection: 'wd_transfer_requests' });

const WDTransferRequest = mongoose.models.WDTransferRequest ||
  mongoose.model('WDTransferRequest', WDSchema, 'wd_transfer_requests');

function daysAgo(n: number) { return new Date(Date.now() - n * 86400000); }
function tid() { return `WDT-${Date.now()}-${Math.random().toString(36).slice(2,6).toUpperCase()}`; }

const WH1 = new mongoose.Types.ObjectId('6aae1dbba857899496265e9f'); // Chennai Main WH-01
const WH2 = new mongoose.Types.ObjectId('6aae1e25a857899496265ea3'); // Adyar WH-02

const REQUESTS = [
  {
    transfer_id:   tid(),
    warehouse_id:  WH1,
    dark_store_id: 'DS-Adyar-01',
    status:        'pending',
    requested_by:  'store_mgr_adyar',
    notes:         'Weekly restock — high demand items',
    createdAt:     daysAgo(0),
    items: [
      { sku: 'APPLE-KG',   product_name: 'Apples (1 kg)',          requested_qty: 50,  approved_qty: 0,  packed_qty: 0,  received_qty: 0 },
      { sku: 'MILK-500ML', product_name: 'Full Cream Milk 500ml',  requested_qty: 100, approved_qty: 0,  packed_qty: 0,  received_qty: 0 },
      { sku: 'TOMATO-KG',  product_name: 'Tomatoes (1 kg)',        requested_qty: 30,  approved_qty: 0,  packed_qty: 0,  received_qty: 0 },
    ],
  },
  {
    transfer_id:   tid(),
    warehouse_id:  WH1,
    dark_store_id: 'DS-HSR-02',
    status:        'accepted',
    requested_by:  'store_mgr_hsr',
    accepted_by:   'warehouse_admin',
    createdAt:     daysAgo(1),
    items: [
      { sku: 'RICE-5KG',  product_name: 'Basmati Rice 5kg',  requested_qty: 20, approved_qty: 20, packed_qty: 0, received_qty: 0 },
      { sku: 'ATTA-10KG', product_name: 'Wheat Flour 10kg',  requested_qty: 15, approved_qty: 12, packed_qty: 0, received_qty: 0 },
    ],
  },
  {
    transfer_id:   tid(),
    warehouse_id:  WH2,
    dark_store_id: 'DS-Whitefield-03',
    status:        'packed',
    requested_by:  'store_mgr_whitefield',
    accepted_by:   'warehouse_admin',
    createdAt:     daysAgo(2),
    items: [
      { sku: 'PANEER-200G', product_name: 'Fresh Paneer 200g', requested_qty: 40, approved_qty: 35, packed_qty: 35, received_qty: 0 },
      { sku: 'BUTTER-500G', product_name: 'Amul Butter 500g',  requested_qty: 25, approved_qty: 20, packed_qty: 20, received_qty: 0 },
    ],
  },
  {
    transfer_id:   tid(),
    warehouse_id:  WH1,
    dark_store_id: 'DS-Koramangala-04',
    status:        'dispatched',
    requested_by:  'store_mgr_km',
    accepted_by:   'warehouse_admin',
    dispatch_date: daysAgo(0),
    driver_name:   'Ramesh Kumar',
    driver_phone:  '+91 98765 43210',
    vehicle_no:    'TN 01 AB 1234',
    createdAt:     daysAgo(3),
    items: [
      { sku: 'DAHI-500G',  product_name: 'Curd 500g',       requested_qty: 60, approved_qty: 60, packed_qty: 60, received_qty: 0 },
      { sku: 'GHEE-1L',    product_name: 'Pure Ghee 1 Ltr', requested_qty: 10, approved_qty: 10, packed_qty: 10, received_qty: 0 },
    ],
  },
  {
    transfer_id:   tid(),
    warehouse_id:  WH2,
    dark_store_id: 'DS-Adyar-01',
    status:        'completed',
    requested_by:  'store_mgr_adyar',
    accepted_by:   'warehouse_admin',
    dispatch_date: daysAgo(4),
    driver_name:   'Suresh Babu',
    driver_phone:  '+91 98765 11111',
    vehicle_no:    'TN 02 CD 5678',
    createdAt:     daysAgo(6),
    items: [
      { sku: 'ONION-KG',   product_name: 'Onions (1 kg)',   requested_qty: 80, approved_qty: 80, packed_qty: 80, received_qty: 80 },
      { sku: 'POTATO-KG',  product_name: 'Potatoes (1 kg)', requested_qty: 60, approved_qty: 60, packed_qty: 60, received_qty: 58 },
    ],
  },
  {
    transfer_id:   tid(),
    warehouse_id:  WH1,
    dark_store_id: 'DS-HSR-02',
    status:        'rejected',
    requested_by:  'store_mgr_hsr',
    notes:         'Out of season — no stock available at warehouse currently',
    createdAt:     daysAgo(2),
    items: [
      { sku: 'MANGO-KG',  product_name: 'Alphonso Mangoes (1 kg)', requested_qty: 25, approved_qty: 0, packed_qty: 0, received_qty: 0 },
    ],
  },
  {
    transfer_id:   tid(),
    warehouse_id:  WH2,
    dark_store_id: 'DS-Whitefield-03',
    status:        'pending',
    requested_by:  'store_mgr_whitefield',
    notes:         'Urgent — stock very low',
    createdAt:     daysAgo(0),
    items: [
      { sku: 'BREAD-WH',  product_name: 'Whole Wheat Bread',    requested_qty: 45, approved_qty: 0, packed_qty: 0, received_qty: 0 },
      { sku: 'EGGS-12',   product_name: 'Farm Eggs (12 pack)',  requested_qty: 30, approved_qty: 0, packed_qty: 0, received_qty: 0 },
    ],
  },
];

async function run() {
  await mongoose.connect(MONGO_URI!);
  console.log('✓ Connected\n');

  const count = await WDTransferRequest.countDocuments();
  if (count > 0) {
    console.log(`  skip — ${count} WD transfer requests already exist`);
    await mongoose.disconnect();
    return;
  }

  await WDTransferRequest.insertMany(REQUESTS);
  console.log(`  ✓ Inserted ${REQUESTS.length} WD transfer requests`);
  console.log('\n✓ Done');
  await mongoose.disconnect();
}

run().catch(err => { console.error(err); process.exit(1); });
