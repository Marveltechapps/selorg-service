import { MongoClient } from 'mongodb';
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
const ORDER_NUM = process.argv[2] || 'ORD-20260923-00059';

const client = new MongoClient(MONGO_URI);
try {
  await client.connect();
} catch {
  console.error('Database connection failed. Check MONGODB_URI and that the database is reachable.');
  try { await client.close(); } catch { /* ignore close errors */ }
  process.exit(1);
}
const db = client.db();

// List all collections
const cols = await db.listCollections().toArray();
console.log('\nCollections:', cols.map(c => c.name).join(', '));

// Find the order
const order = await db.collection('customer_orders').findOne({ orderNumber: ORDER_NUM });
console.log('\nOrder:', order ? {
  _id: String(order._id),
  status: order.status,
  offerHubKey: order.offerHubKey,
  storeId: order.storeId ? String(order.storeId) : null,
  pickerId: order.pickerId ? String(order.pickerId) : null,
  riderStage: order.riderStage,
} : 'NOT FOUND');

// List riders
const riders = await db.collection('pickerusers').find({}).project({
  name: 1, status: 1, isOnline: 1, workforceRole: 1, currentLocationId: 1, homeStoreId: 1, phone: 1,
}).limit(20).toArray();

console.log(`\nAll PickerUsers (${riders.length}):`);
riders.forEach(r => {
  console.log(`  _id=${r._id}  name=${r.name || '—'}  status=${r.status}  isOnline=${r.isOnline}  role=${r.workforceRole || '—'}  hub=${r.currentLocationId || '—'}`);
});

// List push tokens
const tokens = await db.collection('picker_push_tokens').find({ isActive: true }).project({
  pickerId: 1, platform: 1, lastSeenAt: 1,
}).limit(10).toArray();
console.log(`\nActive push tokens (${tokens.length}):`);
tokens.forEach(t => {
  console.log(`  pickerId=${t.pickerId}  platform=${t.platform}`);
});

await client.close();
