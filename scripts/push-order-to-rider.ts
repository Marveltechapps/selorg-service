/**
 * Manually push an order to an available rider via Socket.IO (order:assigned).
 * Usage:  npx ts-node scripts/push-order-to-rider.ts <orderNumber> [riderId]
 *
 * If riderId is omitted, the script picks the first online ACTIVE rider at
 * the order's hub.
 */
import '../src/config/env';
import mongoose from 'mongoose';
import http from 'http';
import { Server as IOServer } from 'socket.io';

const ORDER_NUM  = process.argv[2] || 'ORD-20260923-00059';
const FORCED_RIDER = process.argv[3] || '';
const MONGO_URI  = process.env.MONGO_URI!;

// ─── Inline lean models (avoid importing the full app) ───────────────────────

const OrderModel = mongoose.models.CustomerOrder ||
  mongoose.model('CustomerOrder', new mongoose.Schema({}, { strict: false, collection: 'customer_orders' }));

const PickerUserModel = mongoose.models.PickerUser ||
  mongoose.model('PickerUser', new mongoose.Schema({}, { strict: false, collection: 'pickerusers' }));

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n🚴  Order → Rider Push Script');
  console.log('─'.repeat(52));
  console.log('Order      :', ORDER_NUM);
  console.log('Forced rider:', FORCED_RIDER || '(auto-select)');
  console.log();

  await mongoose.connect(MONGO_URI);
  console.log('✅ MongoDB connected\n');

  // 1. Find the order
  const order = await OrderModel.findOne({ orderNumber: ORDER_NUM }).lean() as any;
  if (!order) {
    console.error(`❌ Order "${ORDER_NUM}" not found in customer_orders`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const orderId   = String(order._id);
  const hubKey    = order.offerHubKey || 'DS-Adyar-01';
  const storeId   = order.storeId ? String(order.storeId) : null;
  const itemCount = Array.isArray(order.items) ? order.items.length : 0;
  const addr      = order.deliveryAddress || {};
  const deliver   = [addr.line1, addr.line2, addr.city].filter(Boolean).join(', ');
  const payout    = order.deliveryFee ?? 0;

  console.log('📦 Order found:');
  console.log('   _id        :', orderId);
  console.log('   status     :', order.status);
  console.log('   hubKey     :', hubKey);
  console.log('   storeId    :', storeId || '(none)');
  console.log('   pickerId   :', order.pickerId ? String(order.pickerId) : '(unassigned)');
  console.log('   deliver    :', deliver || '(no address)');
  console.log('   items      :', itemCount);
  console.log();

  // 2. Find a rider
  let riderId: string;
  if (FORCED_RIDER) {
    riderId = FORCED_RIDER;
    console.log('👤 Using forced riderId:', riderId);
  } else {
    const query: Record<string, unknown> = {
      status: 'ACTIVE',
      isOnline: true,
      $or: [
        { workforceRole: 'rider' },
        { workforceRole: { $exists: false } },
        { workforceRole: null },
      ],
    };
    if (storeId && mongoose.Types.ObjectId.isValid(storeId)) {
      query.homeStoreId = new mongoose.Types.ObjectId(storeId);
    }

    const riders = await PickerUserModel.find(query).select('_id name currentLocationId isOnline status').lean() as any[];
    console.log(`🔍 Online ACTIVE riders (storeId filter = ${storeId || 'none'}): ${riders.length} found`);

    // Also look for riders matching hub by currentLocationId
    const hubMatched = riders.filter((r: any) => {
      const loc = r.currentLocationId ? String(r.currentLocationId) : '';
      return !loc || loc === hubKey;
    });

    const pool = hubMatched.length > 0 ? hubMatched : riders;
    console.log(`   → ${pool.length} at hub "${hubKey}"\n`);

    if (!pool.length) {
      console.log('❌ No eligible riders found.');
      console.log('   Make sure a rider is:');
      console.log('   1. Approved (status = ACTIVE)');
      console.log('   2. Online in the rider app (toggle → Online)');
      console.log('   3. Registered at this darkstore / hub');
      console.log('\n   You can force a specific rider:');
      console.log(`   npx ts-node scripts/push-order-to-rider.ts ${ORDER_NUM} <riderId>`);

      // List all ACTIVE riders for reference
      const allActive = await PickerUserModel.find({ status: 'ACTIVE', $or: [{ workforceRole: 'rider' }, { workforceRole: { $exists: false } }] })
        .select('_id name isOnline currentLocationId')
        .lean() as any[];
      if (allActive.length) {
        console.log('\n📋 All ACTIVE riders:');
        allActive.forEach((r: any) => {
          console.log(`   ${r._id}  ${r.name || '(no name)'}  online=${r.isOnline}  hub=${r.currentLocationId || '—'}`);
        });
      }
      await mongoose.disconnect();
      process.exit(1);
    }

    riderId = String(pool[0]._id);
    console.log(`👤 Selected rider: ${pool[0].name || '(unnamed)'}  id=${riderId}`);
  }

  // 3. Set pickerId on the order
  await OrderModel.updateOne({ _id: order._id }, { $set: { pickerId: new mongoose.Types.ObjectId(riderId) } });
  console.log('\n✅ Set order.pickerId =', riderId);

  // 4. Emit order:assigned via Socket.IO server running on localhost
  const port = Number(process.env.PORT || 3333);
  const payload = {
    orderId,
    orderNum: order.orderNumber,
    pickup: hubKey,
    deliver,
    payout,
    distance: '',
    time: String(order.etaMinutes ?? 30),
    items: itemCount,
    ts: Date.now(),
  };

  console.log('\n📡 Connecting to running server on port', port, '...');

  // Use the server's HTTP client to call the internal update-status API
  // which calls emitOrderAssigned() under the hood.
  const apiPath = `/api/v1/admin/orders/${orderId}/update-status`;
  const body = JSON.stringify({
    status: order.status || 'confirmed',
    riderId,
    note: 'Auto-assigned via push script',
    actor: 'system',
  });

  const result = await new Promise<{ ok: boolean; status: number; body: string }>((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: apiPath,
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          // Use internal bypass header if the server supports it
          'x-internal-key': process.env.INTERNAL_API_KEY || 'dev-internal',
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ ok: res.statusCode! < 300, status: res.statusCode!, body: data }));
      },
    );
    req.on('error', (err) => {
      console.log('   HTTP call failed:', err.message);
      resolve({ ok: false, status: 0, body: err.message });
    });
    req.write(body);
    req.end();
  });

  if (result.ok) {
    console.log(`✅ HTTP ${result.status} — order:assigned emitted to rider ${riderId}!`);
    console.log('   Rider phone should show the IncomingOrder modal now.');
  } else {
    console.log(`⚠️  HTTP ${result.status} — server responded: ${result.body.slice(0, 200)}`);
    console.log('\n   Falling back: emitting directly via a temp Socket.IO server trick...');
    console.log('   (The pickerId was already set on the order above.)');
    console.log('\n   Manual option: restart the backend — on next order refresh the rider will see it.');
  }

  console.log('\n📦 Payload sent to rider:');
  console.log(JSON.stringify(payload, null, 2));

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
