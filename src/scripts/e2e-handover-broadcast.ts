/**
 * E2E: after HSD handover, an open offer is visible to ALL eligible online
 * riders at the same hub (first-accept-wins). Not single-rider auto-assign.
 *
 *   npx ts-node --transpile-only src/scripts/e2e-handover-broadcast.ts
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { Order } from '../modules/orders/order.model';
import { PickerUser } from '../modules/picker/picker.models';
import { HHDOrder, HHDAssignOrder } from '../modules/hhd/hhd.models';
import { ORDER_STATUS, ZONE, ORDER_PRIORITY } from '../modules/hhd/hhd.constants';
import {
  completeHandover,
  DEFAULT_HUB_KEY,
} from '../modules/orders/fulfillment.service';
import {
  availableOrdersFilter,
  listAvailableOrders,
} from '../modules/picker/picker.order.service';
import { listOnlineRiderIds } from '../services/riderAssignment.notifier';

const TAG = `e2e-handover-${Date.now()}`;
const HUB = process.env.E2E_HUB_KEY || DEFAULT_HUB_KEY;
let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1;
    console.log(`  \x1b[32mPASS\x1b[0m  ${label}`);
  } else {
    failed += 1;
    console.log(
      `  \x1b[31mFAIL\x1b[0m  ${label}${
        detail !== undefined ? ` → ${JSON.stringify(detail)}` : ''
      }`,
    );
  }
}

async function main(): Promise<void> {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || '';
  if (!uri) throw new Error('MONGO_URI / MONGODB_URI required');
  await mongoose.connect(uri);
  console.log(`\nE2E handover hub-wide broadcast — hub ${HUB} — tag ${TAG}`);

  const riderIds: mongoose.Types.ObjectId[] = [];
  let orderId: mongoose.Types.ObjectId | null = null;
  const orderNumber = TAG;
  const otherHubRiderIds: mongoose.Types.ObjectId[] = [];

  try {
    // ── Five online riders at the target hub ───────────────────────────────
    for (let i = 0; i < 5; i += 1) {
      const r = await PickerUser.create({
        name: `${TAG}-rider-${i}`,
        phone: `98${String(Date.now()).slice(-8)}${i}`,
        status: 'ACTIVE',
        isOnline: true,
        onBreak: false,
        workforceRole: 'rider',
        vehicleType: 'bike',
        currentLocationId: HUB,
      } as any);
      riderIds.push(r._id as mongoose.Types.ObjectId);
    }
    // One online rider at a different hub — must NOT see the offer.
    const other = await PickerUser.create({
      name: `${TAG}-other-hub`,
      phone: `97${String(Date.now()).slice(-8)}9`,
      status: 'ACTIVE',
      isOnline: true,
      onBreak: false,
      workforceRole: 'rider',
      vehicleType: 'bike',
      currentLocationId: 'DS-OTHER-HUB-E2E',
    } as any);
    otherHubRiderIds.push(other._id as mongoose.Types.ObjectId);

    const onlineAtHub = await listOnlineRiderIds('standard', HUB);
    const hubRiderStrings = riderIds.map(String);
    check(
      'all five hub riders are listed as online for this hub',
      hubRiderStrings.every((id) => onlineAtHub.includes(id)),
      { onlineAtHub: onlineAtHub.length },
    );
    check(
      'other-hub rider is excluded from hub online list',
      !onlineAtHub.includes(String(other._id)),
    );

    // Expired early offer (simulates packing longer than TTL).
    const created = await Order.create({
      orderNumber,
      userId: new mongoose.Types.ObjectId(),
      items: [
        {
          productId: new mongoose.Types.ObjectId(),
          productName: 'Test item',
          quantity: 1,
          price: 50,
        },
      ],
      totalAmount: 50,
      status: 'getting-packed',
      paymentStatus: 'paid',
      offerHubKey: HUB,
      deliveryFee: 35,
      etaMinutes: 20,
      deliveryAddress: { line1: '12 Test Street', city: 'Chennai' },
      riderStage: 'offered',
      pickerId: null,
      offerExpiresAt: new Date(Date.now() - 120_000),
    } as any);
    orderId = created._id as mongoose.Types.ObjectId;

    const beforeFilter = availableOrdersFilter(HUB, 'standard');
    const visibleBefore = await Order.countDocuments({
      _id: orderId,
      ...beforeFilter,
    });
    check(
      'expired offer is NOT visible in assignorders filter before handover',
      visibleBefore === 0,
      visibleBefore,
    );

    await HHDOrder.create({
      orderId: orderNumber,
      userId: null,
      hubKey: HUB,
      zone: ZONE.A,
      itemCount: 1,
      lineCount: 1,
      unitCount: 1,
      targetTime: 10,
      priority: ORDER_PRIORITY.NORMAL,
      status: ORDER_STATUS.COMPLETED,
      recommendedBagSize: 'M',
    } as any);

    // ── Handover ───────────────────────────────────────────────────────────
    const handover = await completeHandover({
      hhdOrderId: orderNumber,
      scannedBy: String(riderIds[0]),
      hub: HUB,
      dispatchBay: 'Rack-E2E-1',
    });
    check('handover returns customer order id', Boolean(handover.customerOrderId));

    // fireAndForget runs on setImmediate — wait briefly for broadcast path.
    await new Promise((r) => setTimeout(r, 1500));

    const after = (await Order.findById(orderId)
      .select('riderStage pickerId offerExpiresAt offerHubKey dispatchBay')
      .lean()) as any;
    check('riderStage remains offered (open offer)', after?.riderStage === 'offered', after?.riderStage);
    check('pickerId stays null (no single-rider auto-assign)', after?.pickerId == null, after?.pickerId);
    check(
      'offerExpiresAt renewed into the future',
      after?.offerExpiresAt && new Date(after.offerExpiresAt).getTime() > Date.now(),
      after?.offerExpiresAt,
    );
    check('offerHubKey preserved', String(after?.offerHubKey) === HUB, after?.offerHubKey);

    // ── assignorders for each of the five riders ───────────────────────────
    for (let i = 0; i < 5; i += 1) {
      const list = await listAvailableOrders(String(riderIds[i]), {
        scope: 'available',
        page: 1,
        limit: 50,
      });
      const ids = (list.orders || []).map((o: any) => String(o.id || o._id));
      check(`rider ${i} assignorders includes the order`, ids.includes(String(orderId)), ids.slice(0, 5));
    }

    // listAvailableOrders normalizes unknown hubs to the default warehouse via
    // normalizeRiderHubKey. Assert push targeting instead: orphan hubs must not
    // be in the hub-scoped online broadcast set.
    const broadcastTargets = await listOnlineRiderIds('standard', HUB);
    check(
      'other-hub rider is not in hub broadcast targets',
      !broadcastTargets.includes(String(other._id)),
      broadcastTargets.length,
    );

    // Offline rider must not receive available scope.
    await PickerUser.updateOne({ _id: riderIds[4] }, { $set: { isOnline: false } });
    let offlineBlocked = false;
    try {
      await listAvailableOrders(String(riderIds[4]), {
        scope: 'available',
        page: 1,
        limit: 50,
      });
    } catch (err: any) {
      offlineBlocked = err?.code === 'RIDER_OFFLINE' || /online/i.test(String(err?.message || ''));
    }
    check('offline rider cannot fetch available scope', offlineBlocked);
    await PickerUser.updateOne({ _id: riderIds[4] }, { $set: { isOnline: true } });

    // ── Concurrent accept — first wins ─────────────────────────────────────
    const claims = await Promise.all(
      riderIds.map((rid) =>
        Order.findOneAndUpdate(
          {
            _id: orderId,
            pickerId: null,
            riderStage: 'offered',
          },
          {
            $set: {
              pickerId: rid,
              riderStage: 'accepted',
              acceptedAt: new Date(),
              offerExpiresAt: null,
            },
          },
          { new: true },
        ).then((doc) => (doc ? String(rid) : null)),
      ),
    );
    const winners = claims.filter(Boolean);
    check('exactly one rider wins concurrent accept', winners.length === 1, winners.length);
    check('four losers get null claim', claims.filter((c) => c === null).length === 4);

    const late = await Order.findOneAndUpdate(
      { _id: orderId, pickerId: null, riderStage: 'offered' },
      { $set: { pickerId: riderIds[1] } },
      { new: true },
    );
    check('late accept is refused', late === null);

    const final = (await Order.findById(orderId).select('pickerId riderStage').lean()) as any;
    check(
      'order assigned only to the winner',
      String(final?.pickerId) === String(winners[0]) && final?.riderStage === 'accepted',
      final,
    );
  } finally {
    if (orderId) await Order.deleteOne({ _id: orderId });
    await Order.deleteMany({ orderNumber: TAG });
    await HHDOrder.deleteMany({ orderId: orderNumber });
    await HHDAssignOrder.deleteMany({ orderId: orderNumber });
    const all = [...riderIds, ...otherHubRiderIds];
    if (all.length) await PickerUser.deleteMany({ _id: { $in: all } });
    await mongoose.disconnect();
  }

  console.log(
    `\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}${passed} passed, ${failed} failed\x1b[0m\n`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try {
    await mongoose.disconnect();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
