/**
 * Create or restore the App Store / Play Store review accounts and four orders.
 * `npx tsx src/scripts/ensure-app-review-demo.ts` is idempotent.
 * `npx tsx src/scripts/ensure-app-review-demo.ts --reset` restores the same four orders.
 * Output contains order numbers and ids only. It does not print the OTP or the database URI.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../database/mongoose';
import { ensureAppReviewDemo, resetAppReviewOrders } from '../modules/app-review/app-review.seed';
import { APP_REVIEW_ORDER_NUMBERS } from '../modules/app-review/app-review.identity';
import { Order } from '../modules/orders/order.model';
import { HHDOrder } from '../modules/hhd/hhd.models';

async function main(): Promise<void> {
  const reset = process.argv.includes('--reset');
  await connectDB();
  const result = reset ? await resetAppReviewOrders() : await ensureAppReviewDemo();
  const numbers = [...APP_REVIEW_ORDER_NUMBERS];
  const orders = await Order.find({ orderNumber: { $in: numbers } })
    .select('orderNumber status riderStage isAppReviewDemo offerHubKey')
    .lean();
  const tickets = await HHDOrder.find({ orderId: { $in: numbers } })
    .select('orderId status userId isAppReviewDemo bagId rackLocation')
    .lean();
  process.stdout.write(`${JSON.stringify({
    reset,
    database: mongoose.connection.name,
    hubKey: result.hubKey,
    pickerId: result.pickerId,
    riderId: result.riderId,
    hhdUserId: result.hhdUserId,
    createdOrders: result.createdOrders,
    orderNumbers: result.orderNumbers,
    orders: orders.map((order) => ({
      orderNumber: order.orderNumber,
      id: String(order._id),
      status: order.status,
      riderStage: order.riderStage,
      demo: order.isAppReviewDemo === true,
      hubKey: order.offerHubKey,
    })),
    tickets: tickets.map((ticket) => ({
      orderId: ticket.orderId,
      status: ticket.status,
      demo: ticket.isAppReviewDemo === true,
      assigned: Boolean(ticket.userId),
      bagId: ticket.bagId || null,
      rackLocation: ticket.rackLocation || null,
    })),
  }, null, 2)}\n`);
  await mongoose.disconnect();
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'seed failed';
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
