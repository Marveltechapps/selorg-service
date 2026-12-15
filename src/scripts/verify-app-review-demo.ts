/**
 * Service-level check for the review accounts. Does not print tokens or the OTP.
 * Restores the four orders before exiting.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../database/mongoose';
import { ensureAppReviewDemo, resetAppReviewOrders } from '../modules/app-review/app-review.seed';
import { APP_REVIEW_ORDER_NUMBERS, APP_REVIEW_PHONES } from '../modules/app-review/app-review.identity';
import { sendOtp, verifyOtp } from '../modules/picker/picker.auth.service';
import { createOTP, verifyOTP } from '../modules/hhd/hhd.otp.service';
import { listAvailableOrders } from '../modules/picker/picker.order.service';
import { Order } from '../modules/orders/order.model';
import { HHDItem, HHDOrder, HHDUser } from '../modules/hhd/hhd.models';
import { PickerUser } from '../modules/picker/picker.models';
import { fixedOtpForAppReviewPhone } from '../modules/app-review/app-review.identity';

async function main(): Promise<void> {
  await connectDB();
  const second = await ensureAppReviewDemo();
  const numbers = [...APP_REVIEW_ORDER_NUMBERS];
  await PickerUser.updateOne({ _id: second.riderId }, { $set: { isOnline: true } });

  const phones = second.phones ?? APP_REVIEW_PHONES;
  const pickerSend = await sendOtp(phones.picker, { intent: 'login', workforceRole: 'picker' });
  const pickerLogin = await verifyOtp(phones.picker, '8667', { intent: 'login', workforceRole: 'picker', clientApp: 'picker' });
  const riderSend = await sendOtp(phones.rider, { intent: 'login', workforceRole: 'rider' });
  const riderLogin = await verifyOtp(phones.rider, '8667', { intent: 'login', workforceRole: 'rider', clientApp: 'rider' });
  const hhdOnPicker = await sendOtp(phones.hhd, { intent: 'login', workforceRole: 'picker' });
  const wrongOtp = await verifyOtp(phones.picker, '0000', { intent: 'login', workforceRole: 'picker', clientApp: 'picker' });
  await createOTP(phones.hhd, 'sms', '8667', { skipRateLimit: true });
  const hhdOk = await verifyOTP(phones.hhd, '8667');
  await createOTP(phones.hhd, 'sms', '8667', { skipRateLimit: true });
  const hhdWrong = await verifyOTP(phones.hhd, '0000');

  const listed = await listAvailableOrders(second.riderId, { scope: 'available', page: 1, limit: 20 });
  const listedNumbers = listed.orders.map((order) => order.num.replace(/^#/, '')).sort();
  const queue = await HHDOrder.find({
    userId: second.hhdUserId,
    isAppReviewDemo: true,
    status: { $in: ['pending', 'received', 'bag_scanned', 'picking', 'photo_verified', 'rack_assigned'] },
  }).select('orderId status').lean();
  const itemCount = await HHDItem.countDocuments({ orderId: { $in: numbers } });
  const hidden = await Order.find({ customerName: 'Meera Krishnan', status: 'confirmed' })
    .select('orderNumber')
    .lean();
  const hhdDemo = await HHDUser.findById(second.hhdUserId).select('isAppReviewDemo').lean();

  const target = await Order.findOne({ orderNumber: 'REV-DEMO-0003' }).select('_id').lean();
  let accept: { ok: boolean; stage?: string; error?: string } = { ok: false };
  if (target?._id) {
    try {
      const updated = await listAvailableOrders(second.riderId, { scope: 'available', page: 1, limit: 1 });
      void updated;
      const { updateOrderStatus } = await import('../modules/picker/picker.order.service');
      const result = await updateOrderStatus(second.riderId, String(target._id), { status: 'accepted' });
      accept = { ok: true, stage: result.riderStage };
    } catch (err) {
      accept = { ok: false, error: err instanceof Error ? err.message : 'accept failed' };
    }
  }

  const restored = await resetAppReviewOrders();
  const after = await Order.find({ orderNumber: { $in: numbers } })
    .select('orderNumber riderStage status')
    .lean();
  const duplicateCount = await Order.countDocuments({ orderNumber: { $in: numbers } });

  process.stdout.write(`${JSON.stringify({
    database: mongoose.connection.name,
    phones,
    secondEnsureCreated: second.createdOrders,
    otherPhoneFixedOtp: fixedOtpForAppReviewPhone('9811100101'),
    pickerSend: pickerSend.success,
    pickerLogin: { success: pickerLogin.success, role: pickerLogin.user?.workforceRole || null, hasToken: Boolean(pickerLogin.token) },
    hhdOnPickerRejected: hhdOnPicker.success === false && hhdOnPicker.statusCode === 404,
    riderLogin: { success: riderLogin.success, role: riderLogin.user?.workforceRole || null, hasToken: Boolean(riderLogin.token) },
    riderSend: riderSend.success,
    wrongOtpRejected: wrongOtp.success === false,
    hhdOtp: hhdOk,
    hhdWrongOtpRejected: hhdWrong === false,
    listedNumbers,
    queue: queue.map((row) => ({ orderId: row.orderId, status: row.status })).sort((a, b) => a.orderId.localeCompare(b.orderId)),
    itemCount,
    hiddenDemoCustomer: hidden.some((row) => String(row.orderNumber).startsWith('REV-DEMO-')),
    hhdFlag: hhdDemo?.isAppReviewDemo === true,
    accept,
    resetCreated: restored.createdOrders,
    afterReset: after.map((row) => ({ orderNumber: row.orderNumber, riderStage: row.riderStage, status: row.status })),
    orderCount: duplicateCount,
  }, null, 2)}\n`);
  await mongoose.disconnect();
}

main().catch(async (err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : 'verify failed'}\n`);
  try {
    await resetAppReviewOrders();
  } catch {
    // The seed reset is best-effort if verification fails after a partial accept.
  }
  process.exit(1);
});
