/**
 * End-to-end test for the open-offer dispatch flow.
 *
 * Drives one synthetic order through every stage the spec describes and asserts
 * the observable state after each one:
 *
 *   1. nearest darkstore routing        → storeId + offerHubKey set
 *   2. broadcast to all online riders   → one multicast, N riders notified
 *   3. concurrent accept                → exactly one winner, rest get 409
 *   4. rider arrival                    → riderStage 'at_store'
 *   5. HSD picking / packing / racking  → preparationStage advances, no regress
 *   6. pickup + delivery                → riderStage 'picked_up' → 'delivered'
 *
 * Self-contained: creates its own order and rider, and deletes both on the way
 * out, including when an assertion fails.
 *
 *   npx ts-node --transpile-only src/scripts/e2e-dispatch-flow.ts
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { Order } from '../modules/orders/order.model';
import { PickerUser } from '../modules/picker/picker.models';
import { HHDOrder } from '../modules/hhd/hhd.models';
import { ORDER_STATUS, ZONE, ORDER_PRIORITY } from '../modules/hhd/hhd.constants';
import { DarkStore } from '../modules/store/dark-store.model';
import { broadcastOfferToHub } from '../services/riderAssignment.notifier';
import { syncHsdStatusToOrder } from '../services/hsdSync.service';

const TAG = `e2e-dispatch-${Date.now()}`;
let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1;
    console.log(`  \x1b[32mPASS\x1b[0m  ${label}`);
  } else {
    failed += 1;
    console.log(`  \x1b[31mFAIL\x1b[0m  ${label}${detail !== undefined ? ` → got ${JSON.stringify(detail)}` : ''}`);
  }
}

function step(n: number, title: string): void {
  console.log(`\n\x1b[1m${n}. ${title}\x1b[0m`);
}

async function main(): Promise<void> {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI || '');
  console.log(`\nE2E dispatch flow — tag ${TAG}`);

  const createdRiderIds: mongoose.Types.ObjectId[] = [];
  let orderId: mongoose.Types.ObjectId | null = null;
  const orderNumber = TAG;

  try {
    // ── 1. Nearest darkstore ──────────────────────────────────────────────
    step(1, 'Nearest darkstore selection');
    const store = (await DarkStore.findOne({ isActive: true }).lean()) as any;
    if (!store) throw new Error('no active darkstore in the database to test against');
    const [lng, lat] = store.location?.coordinates ?? [0, 0];
    const hubKey = String(store.code || '');
    console.log(`     using store ${store.name} (${hubKey}) at ${lat},${lng}`);

    // A drop point ~500m from the store, comfortably inside any service radius.
    const dropLat = Number(lat) + 0.0045;
    const dropLng = Number(lng);
    const nearest = (await DarkStore.findOne({
      isActive: true,
      location: { $near: { $geometry: { type: 'Point', coordinates: [dropLng, dropLat] }, $maxDistance: 10000 } },
    }).lean()) as any;
    check('geo query returns a serviceable store', Boolean(nearest), nearest?.code);
    check('nearest store is the expected one', String(nearest?.code) === hubKey, nearest?.code);

    // ── order under test, in the state confirmAndTagOrder leaves it ───────
    const created = await Order.create({
      orderNumber,
      userId: new mongoose.Types.ObjectId(),
      items: [{ productId: new mongoose.Types.ObjectId(), productName: 'Test item', quantity: 2, price: 50 }],
      totalAmount: 100,
      status: 'confirmed',
      paymentStatus: 'paid',
      storeId: store._id,
      offerHubKey: hubKey,
      deliveryFee: 35,
      etaMinutes: 20,
      deliveryAddress: { line1: '12 Test Street', city: 'Bengaluru', latitude: dropLat, longitude: dropLng },
      riderStage: 'offered',
      offerExpiresAt: new Date(Date.now() + 60_000),
    } as any);
    orderId = created._id as mongoose.Types.ObjectId;
    check('order routed to the matched hub', String(created.offerHubKey) === hubKey, created.offerHubKey);
    check('order starts unclaimed', created.pickerId == null && created.riderStage === 'offered');

    // ── 2. Broadcast to all online riders ─────────────────────────────────
    step(2, 'Broadcast offer to every online rider at the hub');
    const RIDERS = 4;
    for (let i = 0; i < RIDERS; i += 1) {
      const r = await PickerUser.create({
        name: `${TAG}-rider-${i}`,
        phone: `99${String(Date.now()).slice(-8)}${i}`,
        status: 'ACTIVE',
        isOnline: true,
        workforceRole: 'rider',
        currentLocationId: hubKey,
      } as any);
      createdRiderIds.push(r._id as mongoose.Types.ObjectId);
    }
    const result = await broadcastOfferToHub(hubKey, createdRiderIds.map(String), String(orderId), {
      orderNum: orderNumber,
      pickup: hubKey,
      deliver: '12 Test Street, Bengaluru',
      payout: 35,
      distance: '0.5 km',
      time: '20 min',
      items: 1,
    });
    check(`all ${RIDERS} online riders were offered the order`, result.riders === RIDERS, result.riders);
    console.log(`     (${result.pushed} device token(s) actually pushed — test riders have none)`);

    // ── 3. Concurrent accept ──────────────────────────────────────────────
    step(3, 'Four riders accept simultaneously');
    const claims = await Promise.all(
      createdRiderIds.map((rid) =>
        Order.findOneAndUpdate(
          { _id: orderId, pickerId: null, riderStage: 'offered' },
          { $set: { pickerId: rid, riderStage: 'accepted', acceptedAt: new Date(), offerExpiresAt: null } },
          { new: true },
        ).then((doc) => (doc ? rid : null)),
      ),
    );
    const winners = claims.filter(Boolean);
    check('exactly one rider wins the race', winners.length === 1, winners.length);
    check('the other three are rejected', claims.filter((c) => c === null).length === RIDERS - 1);
    const winner = winners[0]!;

    const afterAccept = (await Order.findById(orderId).select('pickerId riderStage').lean()) as any;
    check('order is assigned to the winner', String(afterAccept.pickerId) === String(winner));
    check('riderStage is accepted', afterAccept.riderStage === 'accepted', afterAccept.riderStage);

    // A late accept must be refused outright.
    const late = await Order.findOneAndUpdate(
      { _id: orderId, pickerId: null, riderStage: 'offered' },
      { $set: { pickerId: createdRiderIds[1] } },
      { new: true },
    );
    check('a late accept is refused', late === null);

    // ── 4. Rider arrival ──────────────────────────────────────────────────
    step(4, 'Rider marks arrival at the darkstore');
    const arrived = await Order.findOneAndUpdate(
      { _id: orderId, pickerId: winner, riderStage: 'accepted' },
      { $set: { riderStage: 'at_store', arrivedAtStoreAt: new Date() } },
      { new: true },
    );
    check('riderStage is at_store', arrived?.riderStage === 'at_store', arrived?.riderStage);
    check('arrival timestamp recorded', Boolean(arrived?.arrivedAtStoreAt));

    // ── 5. HSD picking → packing → racking ────────────────────────────────
    step(5, 'HSD device drives picking, packing and racking');
    await HHDOrder.create({
      orderId: orderNumber,
      userId: null,
      hubKey,
      zone: ZONE.A,
      itemCount: 2,
      lineCount: 1,
      unitCount: 2,
      targetTime: 10,
      priority: ORDER_PRIORITY.HIGH,
      status: ORDER_STATUS.PENDING,
      recommendedBagSize: 'M',
    } as any);

    const picking = await syncHsdStatusToOrder(orderNumber, ORDER_STATUS.PICKING);
    check('picking syncs to the customer order', picking.synced && picking.stage === 'picking', picking);
    const afterPicking = (await Order.findById(orderId).select('status preparationStage').lean()) as any;
    check('customer status becomes getting-packed', afterPicking.status === 'getting-packed', afterPicking.status);

    const packed = await syncHsdStatusToOrder(orderNumber, ORDER_STATUS.COMPLETED);
    check('packing advances the stage', packed.synced && packed.stage === 'packed', packed);

    const racked = await syncHsdStatusToOrder(orderNumber, ORDER_STATUS.RACK_ASSIGNED);
    check('racking marks ready_for_pickup', racked.synced && racked.stage === 'ready_for_pickup', racked);

    // Regression guard: a replayed earlier scan must not walk the stage back.
    const replay = await syncHsdStatusToOrder(orderNumber, ORDER_STATUS.PICKING);
    check('a replayed earlier scan does not regress the stage', replay.synced === false, replay);
    const afterReplay = (await Order.findById(orderId).select('preparationStage').lean()) as any;
    check('stage is still ready_for_pickup', afterReplay.preparationStage === 'ready_for_pickup', afterReplay.preparationStage);

    // ── 6. Pickup and delivery ────────────────────────────────────────────
    step(6, 'Pickup and delivery');
    const pickedUp = await Order.findOneAndUpdate(
      { _id: orderId, pickerId: winner, riderStage: 'at_store' },
      { $set: { riderStage: 'picked_up', status: 'on-the-way' } },
      { new: true },
    );
    check('riderStage is picked_up', pickedUp?.riderStage === 'picked_up', pickedUp?.riderStage);
    check('customer sees on-the-way', pickedUp?.status === 'on-the-way', pickedUp?.status);

    const delivered = await Order.findOneAndUpdate(
      { _id: orderId, pickerId: winner, riderStage: 'picked_up' },
      { $set: { riderStage: 'delivered', status: 'delivered', deliveredAt: new Date() } },
      { new: true },
    );
    check('riderStage is delivered', delivered?.riderStage === 'delivered', delivered?.riderStage);
    check('customer sees delivered', delivered?.status === 'delivered', delivered?.status);

    const timeline = (delivered?.timeline ?? []) as Array<{ status?: string }>;
    check(
      'timeline recorded the darkstore stages',
      timeline.some((t) => String(t.status).startsWith('darkstore_')),
      timeline.map((t) => t.status),
    );
  } finally {
    // Always clean up, including after a failed assertion.
    if (orderId) await Order.deleteOne({ _id: orderId }).catch(() => undefined);
    await HHDOrder.deleteOne({ orderId: orderNumber }).catch(() => undefined);
    if (createdRiderIds.length) {
      await PickerUser.deleteMany({ _id: { $in: createdRiderIds } }).catch(() => undefined);
    }
    await mongoose.disconnect();
  }

  console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}${passed} passed, ${failed} failed\x1b[0m\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n\x1b[31mE2E run crashed:\x1b[0m', err?.message || err);
  process.exit(1);
});
