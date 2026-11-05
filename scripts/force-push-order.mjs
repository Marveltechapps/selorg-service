/**
 * Force-push order to rider (fixed version):
 * 1. Approve rider (ACTIVE + isOnline)
 * 2. Reset order to riderStage=offered, pickerId=null, status=confirmed
 *    → order appears in "Available to Accept" list in rider app
 * 3. Emit order:assigned socket event → triggers IncomingOrder modal
 *
 * Usage: node scripts/force-push-order.mjs [riderId] [orderNum] [port]
 */
import { MongoClient, ObjectId } from 'mongodb';
import { io } from 'socket.io-client';
import jwt from 'jsonwebtoken';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { requireMongoUri } from './lib/mongo-uri.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env using require (avoids URL encoding issues with spaces in path)
const require = createRequire(import.meta.url);
try {
  const dotenv = require('dotenv');
  dotenv.config({ path: resolve(__dirname, '../.env') });
} catch { /* dotenv not available, rely on environment vars */ }

// ─── Config ──────────────────────────────────────────────────────────────────
let MONGO_URI;
try {
  MONGO_URI = requireMongoUri();
} catch (err) {
  console.error(err instanceof Error ? err.message : 'MONGODB_URI is required. Refusing to connect.');
  process.exit(1);
}
const RIDER_ID  = process.argv[2] || '6aab8da169d29a948452e46c';
const ORDER_NUM = process.argv[3] || 'ORD-20260923-00059';
const PORT      = process.argv[4] || process.env.PORT || 3333;
const JWT_SECRET        = process.env.JWT_SECRET        || process.env.PICKER_JWT_SECRET || 'insecure-default';
const PICKER_JWT_SECRET = process.env.PICKER_JWT_SECRET || process.env.JWT_SECRET        || 'insecure-default';

console.log('\n Force-Push Order to Rider');
console.log('─'.repeat(50));
console.log('RIDER_ID  :', RIDER_ID);
console.log('ORDER_NUM :', ORDER_NUM);
console.log('SERVER    : http://localhost:' + PORT);
console.log('JWT_SECRET:', JWT_SECRET !== 'insecure-default' ? 'set' : 'MISSING - using default');
console.log();

// ─── DB ───────────────────────────────────────────────────────────────────────
const client = new MongoClient(MONGO_URI);
try {
  await client.connect();
} catch {
  console.error('Database connection failed. Check MONGODB_URI and that the database is reachable.');
  try { await client.close(); } catch { /* ignore close errors */ }
  process.exit(1);
}
const db = client.db();

// ── 1. Approve rider ──────────────────────────────────────────────────────────
console.log('Step 1: Approving rider...');
const rUpdate = await db.collection('picker_users').findOneAndUpdate(
  { _id: new ObjectId(RIDER_ID) },
  { $set: { status: 'ACTIVE', isOnline: true, accountStatus: 'approved' } },
  { returnDocument: 'after' },
);
if (rUpdate) {
  console.log(`  OK  ${rUpdate.name || 'Rider'}  status=ACTIVE  isOnline=true`);
} else {
  console.log('  WARN  Rider not found in picker_users');
}

await db.collection('picker_onboarding_applications').updateMany(
  { pickerId: new ObjectId(RIDER_ID) },
  { $set: { status: 'approved', approvedAt: new Date() } },
);
console.log('  OK  OnboardingApplication -> approved');

// ── 2. Fetch order ────────────────────────────────────────────────────────────
console.log('\nStep 2: Fetching order...');
const order = await db.collection('customer_orders').findOne({ orderNumber: ORDER_NUM });
if (!order) {
  console.error('  ERROR  Order not found:', ORDER_NUM);
  await client.close();
  process.exit(1);
}

const orderId   = String(order._id);
const hubKey    = order.offerHubKey || 'DS-Adyar-01';
const addr      = order.deliveryAddress || {};
const deliver   = [addr.line1, addr.line2, addr.city].filter(Boolean).join(', ');
const itemCount = Array.isArray(order.items) ? order.items.length : 0;
console.log(`  OK  ${order.orderNumber}  current status=${order.status}  hub=${hubKey}`);

// ── 2b. Fix rider's hub key to match the order ────────────────────────────────
await db.collection('picker_users').updateOne(
  { _id: new ObjectId(RIDER_ID) },
  { $set: { currentLocationId: hubKey } },
);
console.log('  OK  rider.currentLocationId =', hubKey, ' (matches order hub)');

// ── 3. Reset order to offered state (shows in "Available to Accept") ──────────
console.log('\nStep 3: Resetting order to offered/confirmed state...');
await db.collection('customer_orders').updateOne(
  { _id: order._id },
  {
    $set: {
      status: 'confirmed',
      riderStage: 'offered',
      deliveryType: 'standard',
      offerHubKey: hubKey,
    },
    $unset: { pickerId: '' },
  },
);
console.log('  OK  order.riderStage=offered  status=confirmed  pickerId=removed');
console.log('  --> Order will appear in "Available to Accept" list in rider app');

await client.close();

// ── 4. Socket: push order:assigned via admin socket ───────────────────────────
console.log('\nStep 4: Pushing order:assigned via admin socket...');

const adminJwt = jwt.sign(
  { sub: 'script-admin', id: 'script-admin', role: 'admin' },
  JWT_SECRET,
  { expiresIn: '5m' },
);

const payload = {
  orderId,
  orderNum: order.orderNumber,
  pickup:   hubKey,
  deliver,
  payout:   order.deliveryFee ?? order.riderPayout ?? 25,
  distance: '',
  time:     String(order.etaMinutes ?? 30),
  items:    itemCount,
};

const serverUrl = `http://localhost:${PORT}`;

await new Promise((resolve) => {
  const socket = io(serverUrl, {
    auth: { token: adminJwt },
    transports: ['websocket', 'polling'],
    timeout: 8000,
  });

  socket.on('connect', () => {
    console.log('  OK  Admin socket connected  sid=' + socket.id);
    console.log('  --> Emitting admin:push_order to rider:', RIDER_ID);
    socket.emit('admin:push_order', { riderId: RIDER_ID, payload });
    setTimeout(() => { socket.disconnect(); resolve(null); }, 2000);
  });

  socket.on('connect_error', (err) => {
    console.log('  WARN  Admin socket error:', err.message);
    console.log('        (Restart the backend server if needed — order is already set in DB)');
    resolve(null);
  });

  setTimeout(() => { socket.disconnect(); resolve(null); }, 8000);
});

// ── 5. Rider socket: join their room so future server pushes reach the app ────
console.log('\nStep 5: Connecting as rider to verify socket room...');
const riderToken = jwt.sign(
  { sub: RIDER_ID, aud: 'picker', workforceRole: 'rider' },
  PICKER_JWT_SECRET,
  { expiresIn: '5m' },
);

await new Promise((resolve) => {
  const riderSocket = io(serverUrl, {
    auth: { token: riderToken },
    transports: ['websocket', 'polling'],
    timeout: 8000,
  });

  riderSocket.on('connect', () => {
    console.log('  OK  Rider socket connected  sid=' + riderSocket.id);
    riderSocket.emit('subscribe:hub', hubKey);
  });

  riderSocket.on('realtime:ready', (data) => {
    console.log('  OK  realtime:ready:', JSON.stringify(data));
    console.log('  --> Rider is in room rider:' + RIDER_ID);
    setTimeout(() => { riderSocket.disconnect(); resolve(null); }, 500);
  });

  riderSocket.on('connect_error', (err) => {
    console.log('  WARN  Rider socket error:', err.message);
    resolve(null);
  });

  setTimeout(() => { riderSocket.disconnect(); resolve(null); }, 6000);
});

console.log(`
================================================================
DONE

  Rider : ${RIDER_ID}  (ACTIVE + isOnline=true)
  Order : ${ORDER_NUM}
          riderStage=offered  status=confirmed  pickerId=removed

  Check the rider app:
  1. Orders tab -> "Available to Accept" section shows this order
  2. Home screen -> IncomingOrder modal should have popped up
     (if socket push succeeded in Step 4)

  If the modal did not appear, open the Orders tab — the order
  appears there within 30 seconds via the polling refresh.

  NOTE: The backend must be running on port ${PORT} for socket
  push to work. The DB changes persist regardless.
================================================================
`);
