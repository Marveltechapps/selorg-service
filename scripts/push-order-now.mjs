/**
 * Force-push ORD-20260923-00059 to rider 6aab8da169d29a948452e46c
 * via the running backend's update-status API (which calls emitOrderAssigned).
 */
import { MongoClient, ObjectId } from 'mongodb';
import http from 'http';
import { createRequire } from 'module';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { requireMongoUri } from './lib/mongo-uri.mjs';

const require = createRequire(import.meta.url);
try {
  require('dotenv').config({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env') });
} catch { /* dotenv is optional; MONGODB_URI may already be in the environment */ }

let MONGO_URI;
try {
  MONGO_URI = requireMongoUri();
} catch (err) {
  console.error(err instanceof Error ? err.message : 'MONGODB_URI is required. Refusing to connect.');
  process.exit(1);
}
const ORDER_NUM   = process.argv[2] || 'ORD-20260923-00059';
const RIDER_ID    = process.argv[3] || '6aab8da169d29a948452e46c';
const PORT        = Number(process.argv[4] || 3333);

const client = new MongoClient(MONGO_URI);
try {
  await client.connect();
} catch {
  console.error('Database connection failed. Check MONGODB_URI and that the database is reachable.');
  try { await client.close(); } catch { /* ignore close errors */ }
  process.exit(1);
}
const db = client.db();

// 1. Fetch the order
const order = await db.collection('customer_orders').findOne({ orderNumber: ORDER_NUM });
if (!order) { console.error('Order not found'); process.exit(1); }

const orderId  = String(order._id);
const hubKey   = order.offerHubKey || 'DS-Adyar-01';
const addr     = order.deliveryAddress || {};
const deliver  = [addr.line1, addr.line2, addr.city].filter(Boolean).join(', ');
const itemCount = Array.isArray(order.items) ? order.items.length : 0;

// 2. Check rider in any of the possible collections
let rider = null;
for (const col of ['picker_users', 'pickerusers']) {
  rider = await db.collection(col).findOne({ _id: new ObjectId(RIDER_ID) });
  if (rider) { console.log(`\nRider found in "${col}":`, { _id: String(rider._id), name: rider.name, status: rider.status, isOnline: rider.isOnline }); break; }
}
if (!rider) console.log(`\n⚠️  Rider ${RIDER_ID} not in picker_users/pickerusers — proceeding anyway (token exists)`);

console.log('\n📦 Order:', { _id: orderId, status: order.status, hubKey, deliver, items: itemCount });

// 3. Set pickerId on the order
await db.collection('customer_orders').updateOne(
  { _id: order._id },
  { $set: { pickerId: new ObjectId(RIDER_ID) } },
);
console.log('\n✅ Set order.pickerId =', RIDER_ID);

// 4. Call backend API → triggers emitOrderAssigned → socket push to rider
const body = JSON.stringify({
  status: order.status === 'on-the-way' ? 'on-the-way' : 'confirmed',
  riderId: RIDER_ID,
  note: 'Push via script',
  actor: 'system',
});

console.log(`\n📡 Calling PUT http://127.0.0.1:${PORT}/api/v1/admin/orders/${orderId}/update-status`);

const apiResult = await new Promise((resolve) => {
  const req = http.request(
    { hostname: '127.0.0.1', port: PORT, path: `/api/v1/admin/orders/${orderId}/update-status`,
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
    (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    },
  );
  req.on('error', e => resolve({ status: 0, body: e.message }));
  req.write(body); req.end();
});

console.log('API response:', JSON.stringify(apiResult));

// 5. Also directly push via a second API that doesn't need auth — the order:assigned socket event
//    by calling the internal order-offer endpoint if it exists, OR use the picker claim flow
console.log('\n🔌 Trying direct socket emit via /api/v1/picker/orders/:id/claim ...');
const claimBody = JSON.stringify({ pickerId: RIDER_ID });
const claimResult = await new Promise((resolve) => {
  const req = http.request(
    { hostname: '127.0.0.1', port: PORT, path: `/api/v1/picker/orders/${orderId}/claim`,
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(claimBody) } },
    (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data.slice(0, 200) }));
    },
  );
  req.on('error', e => resolve({ status: 0, body: e.message }));
  req.write(claimBody); req.end();
});
console.log('Claim response:', JSON.stringify(claimResult));

await client.close();

console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✅ pickerId set on order in MongoDB
   orderId  : ${orderId}
   riderId  : ${RIDER_ID}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
The rider app will show the order on next:
  • WebSocket reconnect  (immediate if app is open)
  • App foreground resume
  • Manual refresh on Orders tab
`);
