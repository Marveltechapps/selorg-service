/**
 * One-shot: renew open-offer TTL + hub broadcast for a stuck order number.
 * Usage: npx tsx -r tsconfig-paths/register -r dotenv/config src/scripts/reoffer-order.ts ORD-20261126-00006
 */
import mongoose from 'mongoose';
import { Order } from '../modules/orders/order.model';
import { tryAutoAssignRiderForOrder } from '../modules/orders/fulfillment.service';
import { resolveWarehouseKey } from '../modules/picker/picker.hub';
import { availableOrdersFilter } from '../modules/picker/picker.order.service';
import { hubKeyAliases } from '../modules/picker/picker.hub';
import { listOnlineRiderIds } from '../services/riderAssignment.notifier';

async function main(): Promise<void> {
  const orderNumber = process.argv[2];
  if (!orderNumber) throw new Error('Pass orderNumber, e.g. ORD-20261126-00006');

  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI missing');
  await mongoose.connect(uri);

  const order = await Order.findOne({ orderNumber });
  if (!order) throw new Error(`Order not found: ${orderNumber}`);

  const hubRaw = String(order.offerHubKey || order.storeId || '');
  const hub = (await resolveWarehouseKey(hubRaw, { fallbackToDefault: false })) || hubRaw;
  const aliases = await hubKeyAliases(hub);

  order.offerHubKey = hub;
  order.pickerId = null as any;
  order.riderStage = 'offered';
  await order.save();

  await tryAutoAssignRiderForOrder(order, { force: true });

  const refreshed = await Order.findById(order._id)
    .select('orderNumber status riderStage pickerId offerHubKey offerExpiresAt dispatchBay')
    .lean();
  const online = await listOnlineRiderIds('standard', hub);
  const filter = availableOrdersFilter(hub, 'standard', aliases);
  const visible = await Order.countDocuments({ ...filter, orderNumber });

  console.log(
    JSON.stringify(
      {
        refreshed,
        canonicalHub: hub,
        aliases,
        onlineRiders: online.length,
        onlineRiderIds: online,
        visibleInAssignOrders: visible,
      },
      null,
      2,
    ),
  );

  await mongoose.disconnect();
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
