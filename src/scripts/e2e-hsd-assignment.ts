/**
 * HSD order assignment / processing E2E against live Mongo through the real
 * Express app. Covers shift eligibility, auto-assignment, the per-picker cap
 * (including under concurrency), the pick → bag → product → photo → rack flow,
 * restart recovery from backend state, lease expiry + reassignment, fencing of
 * the previous holder, completion → history, shift end / offline gating, and
 * idempotent retries.
 *
 * Fixtures live on a unique hub key so no real picker or order is touched,
 * and are removed at the end. Elapsed time is simulated by moving the
 * persisted lease timestamps, which is exactly what the server sweeper reads.
 *
 * Run: npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/e2e-hsd-assignment.ts
 */
import '../config/env';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectDB } from '../database/mongoose';
import { createApp } from '../app';
import { Order } from '../modules/orders/order.model';
import * as fulfillment from '../modules/orders/fulfillment.service';
import {
  PickerUser,
  PickerShift,
  PickerShiftAssignment,
} from '../modules/picker/picker.models';
import { hubDayStart } from '../modules/picker/picker.format';
import {
  HHDUser,
  HHDOrder,
  HHDItem,
  HHDBag,
  HHDPhoto,
  HHDRack,
  HHDAssignOrder,
  HHDCompletedOrder,
  HHDAssignmentLog,
  HHDAssignmentLock,
  HHDScannedItem,
  HHDRefreshToken,
  HHDOTP,
  ensureHhdUserIndexes,
} from '../modules/hhd/hhd.models';
import { createOTP } from '../modules/hhd/hhd.otp.service';
import {
  assignOrderToPicker,
  runAssignmentCycle,
  sweepExpiredAssignments,
  HSD_MAX_ACTIVE_ORDERS,
} from '../modules/hhd/hhd.assignment.service';

const TAG = `asg${Date.now().toString().slice(-7)}`;
const DIGITS = TAG.replace(/\D/g, '');
const HUB = `E2E-HUB-${TAG}`;
const OTP = '4821';
const BASE = '/api/v1/hhd';
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

type Result = { id: string; pass: boolean; detail: string };
const results: Result[] = [];
function check(id: string, cond: unknown, detail: string): void {
  results.push({ id, pass: Boolean(cond), detail });
}

const created = {
  pickers: [] as string[],
  hhds: [] as string[],
  shifts: [] as string[],
  orders: [] as string[],
  numbers: [] as string[],
  identifiers: [] as string[],
};

async function freePhone(): Promise<string> {
  for (;;) {
    const p = `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    const taken = (await PickerUser.exists({ phone: p })) || (await HHDUser.exists({ mobile: p }));
    if (!taken) return p;
  }
}

function hhmm(date: Date): string {
  const ist = new Date(date.getTime() + 330 * 60000);
  return `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
}

/** Shift slot + booking whose window is [start, start + hours). */
async function bookShift(pickerId: string, start: Date, hours: number, status: 'ASSIGNED' | 'STARTED') {
  const end = new Date(start.getTime() + hours * 3600000);
  const day = hubDayStart(start);
  const shift = await PickerShift.create({
    name: `E2E ${TAG}`,
    warehouseKey: HUB,
    startTime: hhmm(start),
    endTime: hhmm(end),
    date: day,
    capacity: 20,
    status: 'SCHEDULED',
    workforceRole: 'picker',
  });
  created.shifts.push(String(shift._id));
  await PickerShiftAssignment.create({
    userId: new mongoose.Types.ObjectId(pickerId),
    shiftId: shift._id,
    date: day,
    warehouseKey: HUB,
    status,
    ...(status === 'STARTED' ? { startedAt: new Date() } : {}),
  });
  return String(shift._id);
}

type Shift = 'started' | 'booked' | 'past' | 'none';

async function mkPicker(label: string, opts: { shift: Shift; online: boolean }) {
  const phone = await freePhone();
  const name = `E2E ${label} ${TAG}`;
  const hhd = await HHDUser.create({
    mobile: phone,
    name,
    role: 'picker',
    isActive: true,
    warehouse: HUB,
    darkstore: HUB,
  });
  const picker = await PickerUser.create({
    phone,
    name,
    status: 'ACTIVE',
    workforceRole: 'picker',
    isOnline: opts.online,
    currentLocationId: HUB,
    hhdUserId: hhd._id,
  });
  created.hhds.push(String(hhd._id));
  created.pickers.push(String(picker._id));
  created.identifiers.push(phone);

  const now = Date.now();
  if (opts.shift === 'started') {
    const shiftId = await bookShift(String(picker._id), new Date(now - 3600000), 4, 'STARTED');
    await PickerUser.updateOne({ _id: picker._id }, { $set: { activeShiftId: shiftId } });
  } else if (opts.shift === 'booked') {
    await bookShift(String(picker._id), new Date(now - 1800000), 4, 'ASSIGNED');
  } else if (opts.shift === 'past') {
    await bookShift(String(picker._id), new Date(now - 6 * 3600000), 2, 'STARTED');
  }
  return { hhdId: String(hhd._id), pickerId: String(picker._id), phone, name };
}

/** Customer order + HSD pick ticket through the real confirmation path. */
async function placeOrder(n: number, viaConfirmation = true): Promise<string> {
  const orderNumber = `${TAG}-${String(n).padStart(2, '0')}`;
  const order = await Order.create({
    userId: new mongoose.Types.ObjectId(),
    orderNumber,
    items: [{ productId: new mongoose.Types.ObjectId(), productName: 'E2E Tomato', quantity: 2, price: 40, variantSize: '500g' }],
    status: 'pending',
    paymentStatus: 'paid',
    paymentMethod: { methodType: 'cash', instrument: 'COD', displayLabel: 'Cash', paymentMode: 'cod' },
    itemTotal: 80,
    totalTax: 0,
    handlingCharge: 0,
    deliveryFee: 0,
    deliveryTip: 0,
    discount: 0,
    walletDeduction: 0,
    onlineAmountDue: 0,
    totalBill: 80,
    deliveryAddress: { line1: '12 Test Street', city: 'Chennai', state: 'TN', pincode: '600020', latitude: 13.0067, longitude: 80.257 },
    deliveryType: 'standard',
    offerHubKey: HUB,
  });
  created.orders.push(String(order._id));
  created.numbers.push(orderNumber);
  if (viaConfirmation) {
    await fulfillment.runPostOrderIntegrations(String(order.userId), { id: String(order._id) }, 'paid', 'cash', 80);
  } else {
    await Order.updateOne({ _id: order._id }, { $set: { status: 'confirmed' } });
    await HHDOrder.create({ orderId: orderNumber, userId: null, hubKey: HUB, zone: 'Zone A', itemCount: 2, lineCount: 1, unitCount: 2, targetTime: 10, status: 'pending', recommendedBagSize: 'M' });
    await HHDItem.create({ orderId: orderNumber, itemCode: `SKU-${orderNumber}`, name: 'E2E Tomato', quantity: 2, scannedQuantity: 0, status: 'pending' });
  }
  return orderNumber;
}

const settle = () => new Promise((r) => setTimeout(r, 400));

async function main() {
  await connectDB();
  await ensureHhdUserIndexes();
  const app = createApp();
  const api = request(app);
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  const login = async (phone: string): Promise<string> => {
    // Simulated app restarts re-login faster than the real OTP resend cooldown.
    await HHDOTP.deleteMany({ identifier: phone });
    await createOTP(phone, 'sms', OTP);
    const res = await api.post(`${BASE}/auth/verify-otp`).send({ phone, otp: OTP });
    if (res.status !== 200) throw new Error(`login failed ${res.status} ${res.body?.message}`);
    return res.body.data.token;
  };
  const queue = async (token: string) => (await api.get(`${BASE}/orders/queue`).set(bearer(token))).body?.data;
  const holder = async (orderId: string) => {
    const o = await HHDOrder.findOne({ orderId }).lean();
    return o?.userId ? String(o.userId) : null;
  };

  try {
    // ── 1. Shift start → eligible ─────────────────────────────────────────────
    const A = await mkPicker('A', { shift: 'booked', online: false });
    const tokA = await login(A.phone);
    const avBefore = (await api.get(`${BASE}/availability`).set(bearer(tokA))).body?.data;
    check('01a.not-eligible-before-shift', avBefore?.eligible === false && avBefore?.code === 'SHIFT_NOT_STARTED' && !!avBefore?.startableShift,
      `eligible=${avBefore?.eligible} code=${avBefore?.code} startable=${!!avBefore?.startableShift}`);

    const first = await placeOrder(1);
    await settle();
    await runAssignmentCycle({ hubKey: HUB });
    check('01b.no-order-before-shift', (await holder(first)) === null, `holder=${await holder(first)}`);

    const started = await api.post(`${BASE}/availability/shift/start`).set(bearer(tokA)).send({});
    check('01.shift-start-eligible', started.status === 200 && started.body?.data?.eligible === true && started.body?.data?.isOnline === true,
      `status=${started.status} eligible=${started.body?.data?.eligible} ${started.body?.message ?? ''}`);

    // ── 2. Order gets assigned ────────────────────────────────────────────────
    check('02.order-assigned', (await holder(first)) === A.hhdId, `holder=${await holder(first)}`);

    // ── 3–5. Multiple orders, cap of 10, 11th not assigned ───────────────────
    const more: string[] = [];
    for (let i = 2; i <= 12; i++) more.push(await placeOrder(i));
    await settle();
    await runAssignmentCycle({ hubKey: HUB });
    const qA = await queue(tokA);
    check('03.multiple-orders', (qA?.orders?.length ?? 0) > 1, `queue=${qA?.orders?.length}`);
    check('04.cap-10-enforced', qA?.activeCount === HSD_MAX_ACTIVE_ORDERS && qA?.orders?.length === HSD_MAX_ACTIVE_ORDERS,
      `activeCount=${qA?.activeCount} max=${qA?.maxActive}`);
    const unassigned = await HHDOrder.countDocuments({ orderId: { $in: [first, ...more] }, userId: null });
    check('05.11th-not-assigned', unassigned === 2, `unassigned=${unassigned} (12 placed, cap ${HSD_MAX_ACTIVE_ORDERS})`);

    // ── Process one order end-to-end with restarts at each step ──────────────
    const target: string = qA.orders[0].id;
    const acc = await api.put(`${BASE}/orders/${target}/accept`).set(bearer(tokA));
    check('proc.accept', acc.status === 200 && acc.body?.data?.order?.currentStep === 'bag_scan',
      `status=${acc.status} step=${acc.body?.data?.order?.currentStep}`);
    const secondAccept = await api.put(`${BASE}/orders/${qA.orders[1].id}/accept`).set(bearer(tokA));
    check('proc.one-in-progress', secondAccept.status === 409 && secondAccept.body?.error?.appCode === 'ANOTHER_ORDER_IN_PROGRESS',
      `status=${secondAccept.status} code=${secondAccept.body?.error?.appCode}`);

    // 11/12 restart during bag scan: fresh login + queue from backend
    const tokA2 = await login(A.phone);
    const r1 = await queue(tokA2);
    const r1o = r1?.orders?.find((o: { id: string }) => o.id === target);
    check('11-12.restart-bag-scan', r1?.inProgressOrderId === target && r1o?.currentStep === 'bag_scan',
      `inProgress=${r1?.inProgressOrderId} step=${r1o?.currentStep}`);

    const bagQr = `BAG-25-M-${DIGITS}1`;
    const bag = await api.post(`${BASE}/bags/scan`).set(bearer(tokA2)).send({ qrCode: bagQr, orderId: target });
    check('proc.bag-scan', bag.status === 200 || bag.status === 201, `status=${bag.status} ${bag.body?.message ?? ''}`);

    const item = await HHDItem.findOne({ orderId: target }).lean();
    const scan1 = await api.post(`${BASE}/items/scan`).set(bearer(tokA2)).send({ orderId: target, barcodeData: item!.itemCode });
    check('proc.product-scan-1', scan1.status === 200 && scan1.body?.data?.verdict === 'success', `status=${scan1.status} verdict=${scan1.body?.data?.verdict}`);

    // 13/14 restart during product scan
    const tokA3 = await login(A.phone);
    const r2 = await queue(tokA3);
    const r2o = r2?.orders?.find((o: { id: string }) => o.id === target);
    const detail = await api.get(`${BASE}/orders/${target}`).set(bearer(tokA3));
    const scannedQty = detail.body?.data?.items?.[0]?.scannedQty ?? detail.body?.data?.items?.[0]?.scannedQuantity;
    check('13-14.restart-product-scan', r2o?.currentStep === 'product_scan' && Number(scannedQty) === 1 && r2o?.bag?.code === bagQr,
      `step=${r2o?.currentStep} scannedQty=${scannedQty} bag=${r2o?.bag?.code}`);

    await api.post(`${BASE}/items/scan`).set(bearer(tokA3)).send({ orderId: target, barcodeData: item!.itemCode });

    // 28 network failure: confirm-pick retried with the same key must not complete the order
    const key = `pick-${TAG}`;
    const c1 = await api.put(`${BASE}/orders/assignorders/${target}/status`).set(bearer(tokA3)).set('Idempotency-Key', key).send({ status: 'completed' });
    const c2 = await api.put(`${BASE}/orders/assignorders/${target}/status`).set(bearer(tokA3)).set('Idempotency-Key', key).send({ status: 'completed' });
    const c3 = await api.put(`${BASE}/orders/assignorders/${target}/status`).set(bearer(tokA3)).send({ status: 'completed' });
    const afterPick = await HHDOrder.findOne({ orderId: target }).lean();
    const inHistoryEarly = await HHDCompletedOrder.exists({ orderId: target });
    check('28a.pick-confirm-not-completion', c1.status === 200 && c2.status === 200 && c3.status === 200 && afterPick?.status === 'picking' && afterPick?.currentStep === 'photo' && !inHistoryEarly,
      `codes=${c1.status}/${c2.status}/${c3.status} status=${afterPick?.status} step=${afterPick?.currentStep} history=${!!inHistoryEarly}`);

    const up = await api.post(`${BASE}/photos`).set(bearer(tokA3)).send({ orderId: target, bagId: bagQr, dataUrl: PNG_1PX });
    const ver = await api.put(`${BASE}/photos/${up.body?.data?.id}/verify`).set(bearer(tokA3));
    check('proc.photo', up.status === 201 && ver.status === 200, `upload=${up.status} verify=${ver.status} ${up.body?.message ?? ''}`);

    // 15/16 restart during rack scan
    const tokA4 = await login(A.phone);
    const r3 = await queue(tokA4);
    const r3o = r3?.orders?.find((o: { id: string }) => o.id === target);
    check('15-16.restart-rack-scan', r3o?.currentStep === 'rack_scan', `step=${r3o?.currentStep}`);

    // 28 network failure on the rack step: a failed scan leaves the order active
    const badRack = await api.post(`${BASE}/racks/scan`).set(bearer(tokA4)).send({ qrCode: 'not-a-rack', orderId: target });
    const afterBad = await HHDOrder.findOne({ orderId: target }).lean();
    check('28b.failed-rack-not-completed', badRack.status === 400 && afterBad?.status === 'photo_verified' && !afterBad?.completedAt,
      `status=${badRack.status} order=${afterBad?.status}`);

    // ── 6–10. Complete → leaves Home → in history → count drops → refill ─────
    const rackQr = `Rack-Z${DIGITS}-Slot1 (E2E Rider)`;
    const rack = await api.post(`${BASE}/racks/scan`).set(bearer(tokA4)).send({ qrCode: rackQr, orderId: target });
    const done = await HHDOrder.findOne({ orderId: target }).lean();
    check('06.complete', rack.status === 200 && done?.status === 'completed' && done?.currentStep === 'completed',
      `status=${rack.status} ${rack.body?.error?.appCode ?? ''} ${rack.body?.message ?? ''} order=${done?.status}`);

    const qAfter = await queue(tokA4);
    check('07.gone-from-home', !qAfter?.orders?.some((o: { id: string }) => o.id === target), `queueIds contains target=${qAfter?.orders?.some((o: { id: string }) => o.id === target)}`);
    const hist = await api.get(`${BASE}/orders/completed`).set(bearer(tokA4));
    const h = (hist.body?.data ?? []).find((o: { id: string }) => o.id === target);
    check('08.in-history', !!h && h.status === 'completed' && !!h.completedAt && h.picker?.name === A.name && h.rack?.code && h.scanSummary?.scannedUnits === 2,
      JSON.stringify({ found: !!h, picker: h?.picker?.name, rack: h?.rack?.code, scan: h?.scanSummary }));
    check('09.count-decreased', qAfter?.activeCount === HSD_MAX_ACTIVE_ORDERS - 1, `activeCount=${qAfter?.activeCount}`);
    await settle();
    await runAssignmentCycle({ hubKey: HUB });
    const qRefill = await queue(tokA4);
    check('10.next-order-assigned', qRefill?.activeCount === HSD_MAX_ACTIVE_ORDERS, `activeCount=${qRefill?.activeCount}`);

    // ── 24. Completed order cannot be reassigned ─────────────────────────────
    const B = await mkPicker('B', { shift: 'started', online: true });
    const tokB = await login(B.phone);
    let reassignCode = 'none';
    try { await assignOrderToPicker(target, B.hhdId, { source: 'admin' }); } catch (e) { reassignCode = String((e as { code?: string }).code); }
    await HHDOrder.updateOne({ orderId: target }, { $set: { assignmentExpiresAt: new Date(Date.now() - 60000) } });
    await sweepExpiredAssignments();
    const doneAfter = await HHDOrder.findOne({ orderId: target }).lean();
    check('24.completed-not-reassigned', reassignCode === 'ORDER_ALREADY_ASSIGNED' && String(doneAfter?.userId) === A.hhdId && doneAfter?.status === 'completed',
      `code=${reassignCode} holder=${doneAfter?.userId} status=${doneAfter?.status}`);
    await runAssignmentCycle({ hubKey: HUB });

    // ── 17/18. Offline < 20 min keeps the assignment ────────────────────────
    const qA5 = await queue(tokA4);
    const next = qA5.orders.find((o: { status: string }) => o.status === 'pending').id as string;
    await api.put(`${BASE}/orders/${next}/accept`).set(bearer(tokA4));
    await api.post(`${BASE}/bags/scan`).set(bearer(tokA4)).send({ qrCode: `BAG-25-M-${DIGITS}2`, orderId: next });
    const now = Date.now();
    await HHDOrder.updateOne({ orderId: next }, { $set: { lastActivityAt: new Date(now - 15 * 60000), assignmentExpiresAt: new Date(now + 5 * 60000) } });
    await sweepExpiredAssignments();
    const tokA5 = await login(A.phone);
    const r4 = await queue(tokA5);
    const r4o = r4?.orders?.find((o: { id: string }) => o.id === next);
    check('17.offline-under-20-kept', (await holder(next)) === A.hhdId, `holder=${await holder(next)}`);
    check('18.restored-on-reconnect', r4?.inProgressOrderId === next && r4o?.currentStep === 'product_scan', `inProgress=${r4?.inProgressOrderId} step=${r4o?.currentStep}`);

    // ── 19–22. Lease lapses → expires → goes to B → A is refused ────────────
    await HHDOrder.updateOne({ orderId: next }, { $set: { lastActivityAt: new Date(now - 21 * 60000), assignmentExpiresAt: new Date(now - 60000) } });
    const sweep = await sweepExpiredAssignments();
    check('19-20.expired', sweep.expired.includes(next), `expired=${JSON.stringify(sweep.expired)}`);
    const moved = await HHDOrder.findOne({ orderId: next }).lean();
    const movedItems = await HHDItem.find({ orderId: next }).lean();
    check('21.reassigned-to-other-picker', String(moved?.userId) === B.hhdId && moved?.status === 'pending' && moved?.currentStep === 'assigned' && !moved?.bagId && movedItems.every((i) => i.scannedQuantity === 0),
      `holder=${moved?.userId} (B=${B.hhdId}) status=${moved?.status} step=${moved?.currentStep} bag=${moved?.bagId}`);
    const oldScan = await api.post(`${BASE}/items/scan`).set(bearer(tokA5)).send({ orderId: next, barcodeData: movedItems[0]?.itemCode });
    const oldView = await api.get(`${BASE}/orders/${next}`).set(bearer(tokA5));
    const qA6 = await queue(tokA5);
    check('22.old-picker-refused', oldScan.status === 409 && oldScan.body?.error?.appCode === 'ASSIGNMENT_EXPIRED' && oldView.body?.error?.appCode === 'ASSIGNMENT_EXPIRED' && qA6?.recentlyExpired?.some((e: { orderId: string }) => e.orderId === next),
      `scan=${oldScan.status}/${oldScan.body?.error?.appCode} view=${oldView.body?.error?.appCode} notice=${qA6?.recentlyExpired?.length}`);
    const bAccept = await api.put(`${BASE}/orders/${next}/accept`).set(bearer(tokB));
    check('21b.new-holder-can-work', bAccept.status === 200, `status=${bAccept.status} ${bAccept.body?.message ?? ''}`);

    // Lapsed lease on an owner action is expired immediately even before a sweep.
    const lazy = qA6.orders.find((o: { status: string }) => o.status === 'pending').id as string;
    await HHDOrder.updateOne({ orderId: lazy }, { $set: { assignmentExpiresAt: new Date(Date.now() - 1000) } });
    const lazyAcc = await api.put(`${BASE}/orders/${lazy}/accept`).set(bearer(tokA5));
    check('20b.lapsed-lease-refused-without-sweep', lazyAcc.status === 409 && lazyAcc.body?.error?.appCode === 'ASSIGNMENT_EXPIRED' && (await holder(lazy)) !== A.hhdId,
      `status=${lazyAcc.status} code=${lazyAcc.body?.error?.appCode} holder=${await holder(lazy)}`);

    // ── 23. Two pickers cannot claim the same order ─────────────────────────
    const C = await mkPicker('C', { shift: 'started', online: true });
    const raceOrder = await placeOrder(40, false);
    const race = await Promise.allSettled([
      assignOrderToPicker(raceOrder, B.hhdId, { source: 'manual' }),
      assignOrderToPicker(raceOrder, C.hhdId, { source: 'manual' }),
      assignOrderToPicker(raceOrder, B.hhdId, { source: 'auto' }),
      runAssignmentCycle({ hubKey: HUB }),
    ]);
    const raceDoc = await HHDOrder.findOne({ orderId: raceOrder }).lean();
    const activeEntries = (raceDoc?.assignmentHistory ?? []).filter((e) => e.outcome === 'active');
    const directWins = race.slice(0, 3).filter((r) => r.status === 'fulfilled').length;
    check('23.single-holder', !!raceDoc?.userId && activeEntries.length === 1 && directWins <= 1,
      `holder=${raceDoc?.userId} activeEntries=${activeEntries.length} directWins=${directWins}`);

    // ── Cap under concurrency: 12 simultaneous assigns to one picker ─────────
    const D = await mkPicker('D', { shift: 'started', online: true });
    await PickerUser.updateMany({ _id: { $in: [B.pickerId, C.pickerId] } }, { $set: { isOnline: false } });
    await PickerUser.updateOne({ _id: A.pickerId }, { $set: { isOnline: false } });
    const burst: string[] = [];
    for (let i = 50; i < 62; i++) burst.push(await placeOrder(i, false));
    const burstRes = await Promise.allSettled(burst.map((o) => assignOrderToPicker(o, D.hhdId, { source: 'auto' })));
    const won = burstRes.filter((r) => r.status === 'fulfilled').length;
    const capped = burstRes.filter((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'ORDER_CAP_REACHED').length;
    const dActive = await HHDOrder.countDocuments({ userId: D.hhdId, status: { $in: ['pending', 'received', 'bag_scanned', 'picking', 'photo_verified', 'rack_assigned'] } });
    check('04b.cap-under-concurrency', won === HSD_MAX_ACTIVE_ORDERS && capped === 2 && dActive === HSD_MAX_ACTIVE_ORDERS,
      `won=${won} capped=${capped} active=${dActive} rejections=${JSON.stringify(burstRes.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason?.code ?? String((r as PromiseRejectedResult).reason)))}`);

    // ── 25. Shift end → unstarted orders released, nothing new assigned ─────
    const tokD = await login(D.phone);
    const endRes = await api.post(`${BASE}/availability/shift/end`).set(bearer(tokD)).send({});
    await runAssignmentCycle({ hubKey: HUB });
    const dAfter = await queue(tokD);
    check('25.shift-end-no-orders', endRes.status === 200 && (endRes.body?.data?.releasedOrderIds?.length ?? 0) === HSD_MAX_ACTIVE_ORDERS && dAfter?.activeCount === 0 && dAfter?.availability?.eligible === false,
      `status=${endRes.status} released=${endRes.body?.data?.releasedOrderIds?.length} active=${dAfter?.activeCount} eligible=${dAfter?.availability?.eligible} ${endRes.body?.message ?? ''}`);

    const P = await mkPicker('Past', { shift: 'past', online: true });
    await runAssignmentCycle({ hubKey: HUB });
    const pCount = await HHDOrder.countDocuments({ userId: P.hhdId });
    check('25b.outside-shift-window-no-orders', pCount === 0, `assigned=${pCount}`);

    // ── 26. Offline → nothing assigned ──────────────────────────────────────
    const E = await mkPicker('Offline', { shift: 'started', online: false });
    await runAssignmentCycle({ hubKey: HUB });
    const eCount = await HHDOrder.countDocuments({ userId: E.hhdId });
    const bCountBefore = await HHDOrder.countDocuments({ userId: B.hhdId });
    await runAssignmentCycle({ hubKey: HUB });
    const bCountAfter = await HHDOrder.countDocuments({ userId: B.hhdId });
    const poolLeft = await HHDOrder.countDocuments({ hubKey: HUB, userId: null, status: 'pending' });
    check('26.offline-no-orders', eCount === 0 && bCountAfter === bCountBefore && poolLeft > 0,
      `offlinePicker=${eCount} B(offline) ${bCountBefore}→${bCountAfter} pool=${poolLeft}`);

    // ── 27. Restart / repeated reads do not duplicate assignments ───────────
    await PickerUser.updateOne({ _id: C.pickerId }, { $set: { isOnline: true } });
    await runAssignmentCycle({ hubKey: HUB });
    const tokC = await login(C.phone);
    const cq1 = await queue(tokC);
    await queue(tokC);
    const tokC2 = await login(C.phone);
    const cq3 = await queue(tokC2);
    const cFirst = cq3.orders[0].id as string;
    await api.put(`${BASE}/orders/${cFirst}/accept`).set(bearer(tokC2));
    await api.put(`${BASE}/orders/${cFirst}/accept`).set(bearer(tokC2));
    const cDoc = await HHDOrder.findOne({ orderId: cFirst }).lean();
    const dupHolders = await HHDOrder.aggregate([
      { $match: { orderId: { $in: created.numbers } } },
      { $project: { active: { $size: { $filter: { input: { $ifNull: ['$assignmentHistory', []] }, cond: { $eq: ['$$this.outcome', 'active'] } } } } } },
      { $match: { active: { $gt: 1 } } },
    ]);
    check('27.no-duplicate-assignments', cq1?.activeCount === cq3?.activeCount && cq3?.activeCount <= HSD_MAX_ACTIVE_ORDERS && cDoc?.status === 'received' && dupHolders.length === 0,
      `counts=${cq1?.activeCount}/${cq3?.activeCount} status=${cDoc?.status} ordersWithMultipleActive=${dupHolders.length}`);
  } catch (err) {
    check('run.aborted', false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  } finally {
    const numbers = created.numbers;
    const hhdOids = created.hhds.map((id) => new mongoose.Types.ObjectId(id));
    await Promise.all([
      HHDOrder.deleteMany({ orderId: { $in: numbers } }),
      HHDItem.deleteMany({ orderId: { $in: numbers } }),
      HHDBag.deleteMany({ orderId: { $in: numbers } }),
      HHDPhoto.deleteMany({ orderId: { $in: numbers } }),
      HHDAssignOrder.deleteMany({ orderId: { $in: numbers } }),
      HHDCompletedOrder.deleteMany({ orderId: { $in: numbers } }),
      HHDAssignmentLog.deleteMany({ orderId: { $in: numbers } }),
      HHDScannedItem.deleteMany({ orderId: { $in: numbers } }),
      HHDRack.deleteMany({ rackIdentifier: `Z${DIGITS}` }),
      Order.deleteMany({ _id: { $in: created.orders } }),
      PickerShiftAssignment.deleteMany({ userId: { $in: created.pickers } }),
      PickerShift.deleteMany({ _id: { $in: created.shifts } }),
      PickerUser.deleteMany({ _id: { $in: created.pickers } }),
      HHDUser.deleteMany({ _id: { $in: hhdOids } }),
      HHDRefreshToken.deleteMany({ userId: { $in: hhdOids } }),
      HHDOTP.deleteMany({ identifier: { $in: created.identifiers } }),
      HHDAssignmentLock.deleteMany({ key: { $in: created.hhds.map((id) => `picker:${id}`) } }),
      mongoose.connection.collection('hhd_idempotency').deleteMany({ userId: { $in: [...created.hhds, ...hhdOids] } }),
    ]).catch((err) => console.error('cleanup failed', err));
  }

  const failed = results.filter((r) => !r.pass);
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id}  ${r.detail}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await mongoose.disconnect();
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
