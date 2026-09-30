/**
 * Shift → booking → attendance E2E against live Mongo through the real Express app.
 *
 *  1. Admin creates + activates a Picker Shift Template (admin HTTP API) → slots reach the app.
 *  2. Booking: DB row, live counts seen by another picker, duplicate, full, race, wrong store.
 *  3. Start My Shift: server check-in timestamp shared by booking + attendance, idempotent, concurrent.
 *  4. Manual checkout: checkout timestamp, worked/overtime from actual timestamps, idempotent retry.
 *  5–7. Automatic checkout at slot end with no client involved, idempotent sweeps, fresh reads after.
 *  8. Overnight slot crossing midnight.  9. 24-hour slot started mid-window.
 *
 * Fixtures live on unique hub keys and are removed at the end. Elapsed time is
 * simulated by moving persisted timestamps / slot windows (exactly what the
 * server reads); the sweeper is scoped to fixture workers so no real worker is touched.
 *
 * Run: npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/e2e-picker-attendance-flow.ts
 */
import '../config/env';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectDB, waitForConnection } from '../database/mongoose';
import { createApp } from '../app';
import {
  PickerUser, PickerShift, PickerShiftAssignment, PickerWorkLocation, PickerAttendance,
  PickerTransaction, PickerWallet, ensurePickerDocumentIndexes,
} from '../modules/picker/picker.models';
import { ShiftTemplate } from '../modules/admin/admin-workforce.models';
import { PICKER_JWT_SECRET, PICKER_TOKEN_AUDIENCE } from '../modules/picker/picker.auth.service';
import { dateDisplay, hoursMinutesDisplay, hubDateKey, hubDayStart, timeOfDayDisplay } from '../modules/picker/picker.format';
import { getAdminJwtSecret } from '../utils/auth';
import { autoCheckoutEndedShifts } from '../modules/picker/picker.attendance.service';
import { slotWindow } from '../modules/picker/picker.shift.service';

const TAG = `paf${Date.now().toString().slice(-7)}`;
const HUB = `E2E-ATT-HUB-${TAG}`;
const OTHER_HUB = `E2E-ATT-OTHER-${TAG}`;
const HUB_NAME = `E2E Attend ${TAG}`;
const BASE = '/api/v1/picker';
const ADMIN = '/api/v1/admin/config/shift-templates';
const H = 3600000;
const MIN = 60000;

type Result = { id: string; pass: boolean; detail: string };
const results: Result[] = [];
function check(id: string, cond: unknown, detail: string): void {
  results.push({ id, pass: Boolean(cond), detail });
}

const created = { pickers: [] as string[], templates: [] as string[] };

function hhmm(date: Date): string {
  const ist = new Date(date.getTime() + 330 * 60000);
  return `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
}

async function freePhone(): Promise<string> {
  for (;;) {
    const p = `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    if (!(await PickerUser.exists({ phone: p }))) return p;
  }
}

async function makePicker(hub: string = HUB) {
  const sid = crypto.randomUUID();
  const user = await PickerUser.create({
    phone: await freePhone(),
    name: `E2E Worker ${TAG}`,
    email: `${TAG}.${created.pickers.length}@e2e.local`,
    status: 'ACTIVE',
    workforceRole: 'picker',
    currentLocationId: hub,
    sessionToken: sid,
  });
  created.pickers.push(String(user._id));
  const token = jwt.sign({ sub: String(user._id), userId: String(user._id), sid }, PICKER_JWT_SECRET, {
    expiresIn: '1h', audience: PICKER_TOKEN_AUDIENCE,
  });
  return { id: String(user._id), token };
}

async function makeShift(start: Date, hours: number, extra: Record<string, unknown> = {}) {
  return PickerShift.create({
    name: `E2E ${TAG}`,
    warehouseKey: HUB,
    date: hubDayStart(start),
    startTime: hhmm(start),
    endTime: hhmm(new Date(start.getTime() + hours * H)),
    capacity: 5,
    breakDuration: 30,
    status: 'SCHEDULED',
    workforceRole: 'picker',
    ...extra,
  });
}

/** Re-times a booked slot (and its booking day) so its window starts at `start` with the given end. */
async function moveSlot(shiftId: unknown, userId: string, start: Date, endTime: string) {
  const day = hubDayStart(start);
  await PickerShift.updateOne({ _id: shiftId }, { $set: { date: day, startTime: hhmm(start), endTime } });
  await PickerShiftAssignment.updateOne({ shiftId, userId: new mongoose.Types.ObjectId(userId) }, { $set: { date: day } });
}

async function main(): Promise<void> {
  await connectDB();
  await waitForConnection(30000);
  await ensurePickerDocumentIndexes();
  const app = createApp();
  const api = request(app);
  const as = (token: string) => ({ Authorization: `Bearer ${token}`, 'X-Selorg-Client': 'picker' });
  const adminToken = jwt.sign(
    { userId: new mongoose.Types.ObjectId().toString(), email: `${TAG}@e2e.admin`, role: 'admin', name: 'E2E Admin' },
    getAdminJwtSecret(),
    { expiresIn: '1h' },
  );
  const asAdmin = { Authorization: `Bearer ${adminToken}` };
  const list = async (token: string) => {
    const res = await api.get(`${BASE}/shifts/available`).query({ view: 'upcoming' }).set(as(token));
    return (res.body?.data || []) as any[];
  };
  const book = (token: string, shiftId: string) => api.post(`${BASE}/shifts/select`).set(as(token)).send({ shiftId });
  const HUB_POS = { latitude: 13.0067, longitude: 80.2206 };
  const onSite = { latitude: HUB_POS.latitude + 20 / 111195, longitude: HUB_POS.longitude, accuracyM: 12 };
  const start = (token: string, shiftId: string) => api.post(`${BASE}/shifts/${shiftId}/start`).set(as(token)).send(onSite);
  const end = (token: string, shiftId: string) => api.post(`${BASE}/shifts/${shiftId}/end`).set(as(token)).send(onSite);
  const summary = async (token: string) => (await api.get(`${BASE}/attendance/summary`).set(as(token))).body?.data;
  const home = async (token: string) => (await api.get(`${BASE}/home/summary`).set(as(token))).body?.data;
  const appCode = (res: request.Response) => res.body?.error?.appCode;
  const attendanceOf = (userId: string) => PickerAttendance.find({ userId: new mongoose.Types.ObjectId(userId) }).lean() as Promise<any[]>;
  const txCount = (attendanceId: unknown) => PickerTransaction.countDocuments({ referenceId: String(attendanceId) });
  const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : null);
  const detail = (sum: any, k: string) => (sum?.detailsRows || []).find((r: any) => r.k === k)?.v as string | undefined;
  const rowsOf = (sum: any) => (sum?.detailsRows || []).map((r: any) => `${r.k}=${r.v}`).join(' | ');

  try {
    await PickerWorkLocation.create([
      { warehouseKey: HUB, name: HUB_NAME, address: 'E2E Road, Adyar, Chennai', type: 'darkstore', isActive: true, coordinates: HUB_POS, geo: { type: 'Point', coordinates: [HUB_POS.longitude, HUB_POS.latitude] } },
      { warehouseKey: OTHER_HUB, name: `E2E Velachery ${crypto.randomUUID().slice(0, 6)}`, address: 'E2E Road, Velachery', type: 'darkstore', isActive: true, coordinates: { latitude: 12.9815, longitude: 80.218 }, geo: { type: 'Point', coordinates: [80.218, 12.9815] } },
    ]);
    const A = await makePicker();
    const B = await makePicker();
    const C = await makePicker();
    const O = await makePicker(OTHER_HUB);

    // ── TEST 1: Admin creates a Picker Shift Template → app shows its slots ──
    const tplName = `TPL Day ${TAG}`;
    await list(A.token); // warms the per-hub generation cache, which activation must invalidate
    const createRes = await api.post(ADMIN).set(asAdmin).send({
      name: tplName, appliesTo: 'Picker', hours: '09:00 – 17:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '2 per store', scope: HUB_NAME,
    });
    const tplId = createRes.body?.data?.id;
    if (tplId) created.templates.push(tplId);
    const tplDoc = tplId ? await ShiftTemplate.findById(tplId).lean() as any : null;
    check('T1.01.template-saved', createRes.status === 201 && tplDoc?.hours === '09:00 – 17:00' && tplDoc?.statusLabel === 'Draft',
      `status=${createRes.status} db.status=${tplDoc?.statusLabel} db.hours=${tplDoc?.hours}`);
    const draftSlots = (await list(A.token)).filter((s) => s.label === tplName);
    check('T1.02.draft-not-offered', draftSlots.length === 0, `draftSlots=${draftSlots.length}`);
    const act = await api.post(`${ADMIN}/${tplId}/activate`).set(asAdmin);
    const afterAct = (await list(A.token)).filter((s) => s.label === tplName);
    const tplRows = await PickerShift.countDocuments({ templateId: new mongoose.Types.ObjectId(tplId), warehouseKey: HUB });
    check('T1.03.activated-template-reaches-app-immediately', act.status === 200 && afterAct.length >= 6 && tplRows === 7
      && afterAct.every((s) => s.capacity === 2 && s.startTime === '09:00' && s.endTime === '17:00' && s.hubId === HUB && s.workforceRole === 'picker'),
    `activate=${act.status} listed=${afterAct.length} dbRows=${tplRows} cap=${afterAct[0]?.capacity} time=${afterAct[0]?.timeDisplay}`);
    const otherHubSees = (await list(O.token)).filter((s) => s.label === tplName).length;
    check('T1.04.scoped-to-dark-store', otherHubSees === 0, `otherHubSlots=${otherHubSees}`);

    // ── TEST 2: Booking ─────────────────────────────────────────────────────
    const tomorrowKey = new Date(hubDayStart(new Date(Date.now() + 24 * H)).getTime() + 330 * MIN).toISOString().slice(0, 10);
    const slot = afterAct.find((s) => s.date === tomorrowKey);
    const b1 = await book(A.token, slot?.id);
    const row = await PickerShiftAssignment.findOne({ userId: A.id, shiftId: slot?.id }).lean() as any;
    check('T2.01.booking-persisted', b1.status === 201 && row?.status === 'ASSIGNED' && String(row?.userId) === A.id && String(row?.shiftId) === slot?.id
      && row?.createdAt && row?.warehouseKey === HUB && b1.body.data?.shift?.bookingState === 'booked',
    `status=${b1.status} db=${row?.status} createdAt=${iso(row?.createdAt)} state=${b1.body.data?.shift?.bookingState}`);
    const bView = (await list(B.token)).find((s) => s.id === slot?.id);
    check('T2.02.other-user-sees-live-count', bView?.bookedCount === 1 && bView?.remainingSlots === 1 && bView?.bookingState === 'available',
      `booked=${bView?.bookedCount} remaining=${bView?.remainingSlots} state=${bView?.bookingState}`);
    const dup = await book(A.token, slot?.id);
    check('T2.03.duplicate-rejected', dup.status === 409 && appCode(dup) === 'SHIFT_ALREADY_BOOKED', `status=${dup.status} code=${appCode(dup)}`);
    const b2 = await book(B.token, slot?.id);
    const b3 = await book(C.token, slot?.id);
    const cView = (await list(C.token)).find((s) => s.id === slot?.id);
    check('T2.04.max-people-enforced', b2.status === 201 && b3.status === 409 && appCode(b3) === 'SHIFT_FULL' && cView?.bookingState === 'full' && cView?.remainingSlots === 0,
      `b2=${b2.status} b3=${b3.status}/${appCode(b3)} cState=${cView?.bookingState}`);
    const wrongStore = await book(O.token, slot?.id);
    check('T2.05.wrong-dark-store-rejected', wrongStore.status === 403 && appCode(wrongStore) === 'WRONG_DARK_STORE', `status=${wrongStore.status} code=${appCode(wrongStore)}`);

    const raceSlot = await makeShift(new Date(Date.now() + 30 * H), 4, { capacity: 1, name: `Race ${TAG}` });
    const racers = await Promise.all([1, 2, 3, 4, 5].map(() => makePicker()));
    const raceRes = await Promise.all(racers.map((p) => book(p.token, String(raceSlot._id))));
    const raceLive = await PickerShiftAssignment.countDocuments({ shiftId: raceSlot._id, status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] } });
    check('T2.06.concurrent-overbooking-prevented', raceRes.filter((r) => r.status === 201).length === 1 && raceLive === 1,
      `201s=${raceRes.filter((r) => r.status === 201).length} liveRows=${raceLive} codes=${raceRes.map((r) => appCode(r) || r.status).join(',')}`);

    // ── TEST 3: Start My Shift ──────────────────────────────────────────────
    const sA = await makeShift(new Date(Date.now() + 3 * H), 8, { name: `Start ${TAG}` });
    await book(A.token, String(sA._id));
    const aStart = new Date(Date.now() - 7 * MIN);
    await moveSlot(sA._id, A.id, aStart, hhmm(new Date(aStart.getTime() + 8 * H)));
    const st = await start(A.token, String(sA._id));
    const aBooking = await PickerShiftAssignment.findOne({ userId: A.id, shiftId: sA._id }).lean() as any;
    const aAtt = (await attendanceOf(A.id)).filter((r) => String(r.assignmentId) === String(aBooking?._id));
    const aUser = await PickerUser.findById(A.id).select('isOnline activeShiftId').lean() as any;
    check('T3.01.start-updates-booking-and-attendance', st.status === 200 && aBooking?.status === 'STARTED' && aAtt.length === 1
      && aAtt[0].status === 'ON_DUTY' && aUser?.isOnline === true && String(aUser?.activeShiftId) === String(sA._id),
    `status=${st.status} booking=${aBooking?.status} attendance=${aAtt.length}/${aAtt[0]?.status} online=${aUser?.isOnline}`);
    check('T3.02.check-in-is-one-server-timestamp', iso(aAtt[0]?.punchIn) === iso(aBooking?.startedAt) && st.body.data?.startedAt === iso(aBooking?.startedAt)
      && aAtt[0]?.lateByMinutes >= 6 && aAtt[0]?.lateByMinutes <= 8,
    `punchIn=${iso(aAtt[0]?.punchIn)} startedAt=${iso(aBooking?.startedAt)} response=${st.body.data?.startedAt} late=${aAtt[0]?.lateByMinutes}m`);
    const retry = await start(A.token, String(sA._id));
    check('T3.03.start-retry-idempotent', retry.status === 200 && retry.body.data?.startedAt === st.body.data?.startedAt
      && (await attendanceOf(A.id)).length === 1, `status=${retry.status} startedAt=${retry.body.data?.startedAt}`);

    const Q = await makePicker();
    const sQ = await makeShift(new Date(Date.now() + 3 * H), 6, { name: `Concurrent ${TAG}` });
    await book(Q.token, String(sQ._id));
    const qStart = new Date(Date.now() - 2 * MIN);
    await moveSlot(sQ._id, Q.id, qStart, hhmm(new Date(qStart.getTime() + 6 * H)));
    const qRes = await Promise.all([1, 2, 3].map(() => start(Q.token, String(sQ._id))));
    const qAtt = await attendanceOf(Q.id);
    check('T3.04.concurrent-start-one-attendance', qRes.every((r) => r.status === 200) && qAtt.length === 1
      && new Set(qRes.map((r) => r.body.data?.startedAt)).size === 1,
    `statuses=${qRes.map((r) => r.status).join(',')} attendance=${qAtt.length} startedAts=${new Set(qRes.map((r) => r.body.data?.startedAt)).size}`);

    const sumA = await summary(A.token);
    const homeA = await home(A.token);
    const listA = (await list(A.token)).find((s) => s.id === String(sA._id));
    check('T3.05.app-reads-on-duty', sumA?.present?.onDuty === true && sumA?.present?.checkInAt === iso(aAtt[0]?.punchIn)
      && homeA?.shift?.active === true && listA?.bookingState === 'started' && listA?.myStartedAt === iso(aBooking?.startedAt),
    `onDuty=${sumA?.present?.onDuty} checkInAt=${sumA?.present?.checkInAt} home.active=${homeA?.shift?.active} slot=${listA?.bookingState}`);
    const aWin = slotWindow(await PickerShift.findById(sA._id).lean(), aBooking.date)!;
    const aExpectedOut = hubDateKey(aWin.endAt) === hubDateKey(aWin.startAt)
      ? timeOfDayDisplay(aWin.endAt)
      : `${timeOfDayDisplay(aWin.endAt)}, ${dateDisplay(aWin.endAt)}`;
    check('D.H.details-after-start', sumA?.present?.state === 'on_duty' && sumA?.present?.statusLabel === 'On duty'
      && detail(sumA, 'Punch In') === timeOfDayDisplay(new Date(aAtt[0]?.punchIn)) && detail(sumA, 'Expected Punch Out') === aExpectedOut
      && detail(sumA, 'Scheduled Hours') === '8h' && sumA?.present?.shiftEndAt === iso(aWin.endAt) && detail(sumA, 'Warehouse / Darkstore') === HUB_NAME
      && sumA?.present?.checkInAt === iso(aAtt[0]?.punchIn) && sumA?.present?.workedSeconds >= 0 && sumA?.present?.workedSeconds < 120,
    `state=${sumA?.present?.state} worked=${sumA?.present?.workedSeconds}s pct=${sumA?.present?.pct} rows: ${rowsOf(sumA)}`);

    const bEndsA = await end(B.token, String(sA._id));
    const bStartsA = await start(B.token, String(sA._id));
    const aStillOpen = (await attendanceOf(A.id))[0];
    check('T3.06.cannot-touch-another-workers-shift', bEndsA.status === 404 && bStartsA.status === 404 && !aStillOpen?.punchOut,
      `end=${bEndsA.status}/${appCode(bEndsA)} start=${bStartsA.status}/${appCode(bStartsA)} aOpen=${!aStillOpen?.punchOut}`);

    // ── TEST 4: Manual checkout ─────────────────────────────────────────────
    const checkIn = new Date(Date.now() - 575 * MIN);
    await PickerShiftAssignment.updateOne({ _id: aBooking._id }, { $set: { startedAt: checkIn } });
    await PickerAttendance.updateOne({ assignmentId: aBooking._id }, { $set: { punchIn: checkIn } });
    const out = await end(A.token, String(sA._id));
    const aDone = await PickerShiftAssignment.findById(aBooking._id).lean() as any;
    const aClosed = await PickerAttendance.findOne({ assignmentId: aBooking._id }).lean() as any;
    const expectWorked = Math.floor((new Date(aClosed?.punchOut).getTime() - checkIn.getTime()) / MIN);
    const aUserOff = await PickerUser.findById(A.id).select('isOnline activeShiftId').lean() as any;
    check('T4.01.checkout-persisted', out.status === 200 && aDone?.status === 'COMPLETED' && aDone?.completionType === 'manual'
      && iso(aClosed?.punchOut) === iso(aDone?.completedAt) && out.body.data?.completedAt === iso(aDone?.completedAt)
      && aClosed?.checkoutType === 'manual' && aUserOff?.isOnline === false && !aUserOff?.activeShiftId,
    `status=${out.status} booking=${aDone?.status}/${aDone?.completionType} punchOut=${iso(aClosed?.punchOut)} completedAt=${iso(aDone?.completedAt)} online=${aUserOff?.isOnline}`);
    check('T4.02.worked-hours-from-actual-timestamps', aClosed?.totalWorkedMinutes === expectWorked && expectWorked >= 574 && expectWorked <= 576
      && aClosed?.overtimeMinutes === Math.max(0, expectWorked - 480) && aClosed?.status === 'present',
    `checkIn=${iso(checkIn)} checkOut=${iso(aClosed?.punchOut)} worked=${aClosed?.totalWorkedMinutes}m expected=${expectWorked}m ot=${aClosed?.overtimeMinutes}m`);
    const tx1 = await txCount(aClosed?._id);
    const outRetry = await end(A.token, String(sA._id));
    const tx2 = await txCount(aClosed?._id);
    check('T4.03.checkout-retry-idempotent', outRetry.status === 200 && outRetry.body.data?.completedAt === out.body.data?.completedAt
      && tx1 === 1 && tx2 === 1 && (await attendanceOf(A.id)).length === 1,
    `retry=${outRetry.status} completedAt=${outRetry.body.data?.completedAt} earningsTx=${tx1}->${tx2}`);
    const sumA2 = await summary(A.token);
    const homeA2 = await home(A.token);
    const listA2 = (await list(A.token)).find((s) => s.id === String(sA._id));
    check('T4.04.app-reads-completed', sumA2?.present?.onDuty === false && sumA2?.present?.checkOutAt === iso(aClosed?.punchOut)
      && sumA2?.present?.checkoutType === 'manual' && homeA2?.shift?.active === false && listA2?.bookingState === 'completed',
    `onDuty=${sumA2?.present?.onDuty} checkOutAt=${sumA2?.present?.checkOutAt} home.active=${homeA2?.shift?.active} slot=${listA2?.bookingState}`);
    // A also holds tomorrow's booking from TEST 2; Details must stay on the shift just worked.
    check('D.I.details-after-checkout', sumA2?.present?.state === 'completed' && sumA2?.present?.statusLabel === 'Completed'
      && detail(sumA2, 'Punch Out')?.startsWith(timeOfDayDisplay(new Date(aClosed?.punchOut)))
      && detail(sumA2, 'Worked Hours') === hoursMinutesDisplay(aClosed?.totalWorkedMinutes) && detail(sumA2, 'Scheduled Hours') === '8h'
      && detail(sumA2, 'Expected Punch Out') === aExpectedOut && detail(sumA2, 'Overtime') === hoursMinutesDisplay(aClosed?.overtimeMinutes)
      && sumA2?.present?.pct === 100,
    `state=${sumA2?.present?.state} rows: ${rowsOf(sumA2)}`);

    // ── Details: booked, not started (today's 6 PM → 4 AM overnight slot) ──
    const P = await makePicker();
    const sixPm = new Date(hubDayStart(new Date()).getTime() + 18 * H);
    const sP = await makeShift(sixPm, 10, { name: `Night ${TAG}` });
    const pBook = await book(P.token, String(sP._id));
    const sumP = await summary(P.token);
    const pWin = slotWindow(await PickerShift.findById(sP._id).lean(), (await PickerShiftAssignment.findOne({ userId: P.id }).lean() as any)?.date)!;
    check('D.A+D.booked-overnight-details', pBook.status === 201 && sumP?.present?.state === 'booked' && /^Booked/.test(sumP?.present?.statusLabel)
      && detail(sumP, 'Punch In') === '—' && detail(sumP, 'Scheduled Hours') === '10h' && sumP?.present?.scheduledMinutes === 600
      && detail(sumP, 'Expected Punch Out') === `4:00 AM, ${dateDisplay(pWin.endAt)}` && sumP?.present?.shiftEndAt === iso(pWin.endAt)
      && detail(sumP, 'Warehouse / Darkstore') === HUB_NAME && sumP?.present?.workedSeconds === 0,
    `book=${pBook.status} state=${sumP?.present?.state} status="${sumP?.present?.statusLabel}" rows: ${rowsOf(sumP)}`);

    // ── TEST 5–7: Automatic checkout at shift end (no client involved) ──────
    const D = await makePicker();
    const sD = await makeShift(new Date(Date.now() + 3 * H), 3, { name: `Auto ${TAG}` });
    await book(D.token, String(sD._id));
    const dStart = new Date(Date.now() - 2 * H);
    await moveSlot(sD._id, D.id, dStart, hhmm(new Date(Date.now() + H)));
    const dSt = await start(D.token, String(sD._id));
    const dBooking = await PickerShiftAssignment.findOne({ userId: D.id, shiftId: sD._id }).lean() as any;
    const dCheckIn = new Date(Date.now() - 110 * MIN);
    await PickerShiftAssignment.updateOne({ _id: dBooking._id }, { $set: { startedAt: dCheckIn } });
    await PickerAttendance.updateOne({ assignmentId: dBooking._id }, { $set: { punchIn: dCheckIn } });
    // The slot's end passes while the app is closed: no request is made from here until the reads in TEST 7.
    await PickerShift.updateOne({ _id: sD._id }, { $set: { endTime: hhmm(new Date(Date.now() - MIN)) } });
    const dShift = await PickerShift.findById(sD._id).lean() as any;
    const dEndAt = slotWindow(dShift, dBooking.date)!.endAt;
    const sweeps = await Promise.all([1, 2, 3].map(() => autoCheckoutEndedShifts(new Date(), { userIds: [D.id] })));
    const dDone = await PickerShiftAssignment.findById(dBooking._id).lean() as any;
    const dClosed = await PickerAttendance.findOne({ assignmentId: dBooking._id }).lean() as any;
    const dUser = await PickerUser.findById(D.id).select('isOnline activeShiftId').lean() as any;
    const dExpect = Math.floor((dEndAt.getTime() - dCheckIn.getTime()) / MIN);
    check('T5.01.backend-auto-checkout', dSt.status === 200 && dDone?.status === 'COMPLETED' && dDone?.completionType === 'auto_shift_end'
      && iso(dDone?.completedAt) === iso(dEndAt) && iso(dClosed?.punchOut) === iso(dEndAt) && dClosed?.checkoutType === 'auto_shift_end'
      && dUser?.isOnline === false && !dUser?.activeShiftId,
    `start=${dSt.status} booking=${dDone?.status}/${dDone?.completionType} endAt=${iso(dEndAt)} completedAt=${iso(dDone?.completedAt)} punchOut=${iso(dClosed?.punchOut)} online=${dUser?.isOnline}`);
    check('T5.02.auto-checkout-worked-hours', dClosed?.totalWorkedMinutes === dExpect && dExpect >= 105 && dExpect <= 111,
      `checkIn=${iso(dCheckIn)} autoOut=${iso(dEndAt)} worked=${dClosed?.totalWorkedMinutes}m expected=${dExpect}m`);
    const totalCompleted = sweeps.reduce((s, r) => s + r.assignments, 0);
    const again = await autoCheckoutEndedShifts(new Date(), { userIds: [D.id] });
    check('T6.01.sweep-idempotent-and-concurrency-safe', totalCompleted === 1 && again.assignments === 0 && again.attendance === 0
      && (await attendanceOf(D.id)).length === 1 && (await txCount(dClosed?._id)) === 1,
    `concurrentSweeps=${JSON.stringify(sweeps)} rerun=${JSON.stringify(again)} earningsTx=${await txCount(dClosed?._id)}`);
    const homeD = await home(D.token);
    const sumD = await summary(D.token);
    const listD = (await list(D.token)).find((s) => s.id === String(sD._id));
    const punchOutRow = (sumD?.detailsRows || []).find((r: any) => r.k === 'Punch Out')?.v;
    check('T7.01.reopened-app-reads-completed', homeD?.shift?.active === false && sumD?.present?.onDuty === false
      && sumD?.present?.checkoutType === 'auto_shift_end' && /auto/.test(punchOutRow || '') && listD?.bookingState === 'completed',
    `home.active=${homeD?.shift?.active} onDuty=${sumD?.present?.onDuty} type=${sumD?.present?.checkoutType} punchOut="${punchOutRow}" slot=${listD?.bookingState}`);
    check('D.F.details-after-auto-checkout', sumD?.present?.state === 'completed' && sumD?.present?.statusLabel === 'Completed · auto checkout'
      && detail(sumD, 'Worked Hours') === hoursMinutesDisplay(dClosed?.totalWorkedMinutes) && detail(sumD, 'Expected Punch Out') === timeOfDayDisplay(dEndAt),
    `status="${sumD?.present?.statusLabel}" rows: ${rowsOf(sumD)}`);
    const staleCheckout = await end(D.token, String(sD._id));
    check('T7.02.stale-app-checkout-after-auto', staleCheckout.status === 200 && staleCheckout.body.data?.completedAt === iso(dEndAt)
      && (await txCount(dClosed?._id)) === 1,
    `status=${staleCheckout.status} completedAt=${staleCheckout.body.data?.completedAt}`);

    // ── TEST 8: Overnight slot crossing midnight ────────────────────────────
    const N = await makePicker();
    const sN = await makeShift(new Date(Date.now() + 3 * H), 4, { name: `Overnight ${TAG}` });
    await book(N.token, String(sN._id));
    const nStart = new Date(Date.now() - 22 * H);
    await moveSlot(sN._id, N.id, nStart, hhmm(new Date(Date.now() + H)));
    const nSlot = (await list(N.token)).find((s) => s.id === String(sN._id));
    const nSt = await start(N.token, String(sN._id));
    const nBooking = await PickerShiftAssignment.findOne({ userId: N.id, shiftId: sN._id }).lean() as any;
    const nCheckIn = new Date(nStart.getTime() + 10 * MIN);
    await PickerShiftAssignment.updateOne({ _id: nBooking._id }, { $set: { startedAt: nCheckIn } });
    await PickerAttendance.updateOne({ assignmentId: nBooking._id }, { $set: { punchIn: nCheckIn } });
    const sumN = await summary(N.token);
    check('T8.01.overnight-window-and-start', nSlot?.isOvernight === true && nSlot?.durationMinutes === 23 * 60 && nSt.status === 200,
      `overnight=${nSlot?.isOvernight} window=${nSlot?.startAt}→${nSlot?.endAt} start=${nSt.status}/${appCode(nSt)}`);
    check('T8.02.on-duty-after-midnight', sumN?.present?.onDuty === true && sumN?.present?.checkInAt === iso(nCheckIn),
      `checkIn(yesterday)=${iso(nCheckIn)} onDuty=${sumN?.present?.onDuty} checkInAt=${sumN?.present?.checkInAt}`);
    const nWin = slotWindow(await PickerShift.findById(sN._id).lean(), nBooking.date)!;
    check('D.D.overnight-on-duty-details', sumN?.present?.state === 'on_duty' && sumN?.present?.scheduledMinutes === 23 * 60
      && detail(sumN, 'Scheduled Hours') === '23h' && detail(sumN, 'Punch In') === `${timeOfDayDisplay(nCheckIn)}, ${dateDisplay(nCheckIn)}`
      && detail(sumN, 'Expected Punch Out') === `${timeOfDayDisplay(nWin.endAt)}, ${dateDisplay(nWin.endAt)}` && sumN?.present?.workedSeconds > 21 * 3600,
    `worked=${sumN?.present?.workedSeconds}s rows: ${rowsOf(sumN)}`);
    await PickerShift.updateOne({ _id: sN._id }, { $set: { endTime: hhmm(new Date(Date.now() - MIN)) } });
    const nEndAt = slotWindow(await PickerShift.findById(sN._id).lean(), nBooking.date)!.endAt;
    await autoCheckoutEndedShifts(new Date(), { userIds: [N.id] });
    const nClosed = await PickerAttendance.findOne({ assignmentId: nBooking._id }).lean() as any;
    const nExpect = Math.floor((nEndAt.getTime() - nCheckIn.getTime()) / MIN);
    check('T8.03.overnight-auto-checkout-next-day', iso(nClosed?.punchOut) === iso(nEndAt) && nEndAt.getTime() > nCheckIn.getTime()
      && nClosed?.totalWorkedMinutes === nExpect && nExpect > 20 * 60,
    `checkIn=${iso(nCheckIn)} out=${iso(nClosed?.punchOut)} worked=${nClosed?.totalWorkedMinutes}m expected=${nExpect}m`);

    // ── TEST 9: 24-hour slot started mid-window ─────────────────────────────
    const T = await makePicker();
    const sT = await makeShift(new Date(Date.now() + 3 * H), 4, { name: `FullDay ${TAG}` });
    await book(T.token, String(sT._id));
    const tStart = new Date(Date.now() - 5 * H);
    await moveSlot(sT._id, T.id, tStart, hhmm(tStart));
    const tSlot = (await list(T.token)).find((s) => s.id === String(sT._id));
    const tSt = await start(T.token, String(sT._id));
    const tBooking = await PickerShiftAssignment.findOne({ userId: T.id, shiftId: sT._id }).lean() as any;
    const tWindow = slotWindow(await PickerShift.findById(sT._id).lean(), tBooking.date)!;
    const sumT = await summary(T.token);
    check('D.E.24h-details', sumT?.present?.state === 'on_duty' && sumT?.present?.scheduledMinutes === 1440 && detail(sumT, 'Scheduled Hours') === '24h'
      && detail(sumT, 'Expected Punch Out') === `${timeOfDayDisplay(tWindow.endAt)}, ${dateDisplay(tWindow.endAt)}` && sumT?.present?.shiftEndAt === iso(tWindow.endAt),
    `rows: ${rowsOf(sumT)}`);
    const tNow = await autoCheckoutEndedShifts(new Date(), { userIds: [T.id] });
    const tLater = await autoCheckoutEndedShifts(new Date(tWindow.endAt.getTime() + MIN), { userIds: [T.id] });
    const tClosed = await PickerAttendance.findOne({ assignmentId: tBooking._id }).lean() as any;
    check('T9.01.24h-start-any-time-in-window', tSlot?.durationMinutes === 1440 && tSt.status === 200 && tBooking?.status === 'STARTED',
      `duration=${tSlot?.durationMinutes} start=${tSt.status}/${appCode(tSt)} (5h after slot start)`);
    check('T9.02.24h-closed-only-at-its-end', tNow.assignments === 0 && tLater.assignments === 1 && iso(tClosed?.punchOut) === iso(tWindow.endAt)
      && tWindow.endAt.getTime() - tWindow.startAt.getTime() === 24 * H,
    `sweepNow=${tNow.assignments} sweepAfterEnd=${tLater.assignments} out=${iso(tClosed?.punchOut)} windowEnd=${iso(tWindow.endAt)}`);
  } catch (err) {
    check('run.aborted', false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  } finally {
    const pickerOids = created.pickers.map((id) => new mongoose.Types.ObjectId(id));
    await Promise.all([
      PickerShiftAssignment.deleteMany({ userId: { $in: pickerOids } }),
      PickerAttendance.deleteMany({ userId: { $in: pickerOids } }),
      PickerTransaction.deleteMany({ userId: { $in: pickerOids } }),
      PickerWallet.deleteMany({ userId: { $in: pickerOids } }),
      PickerShift.deleteMany({ warehouseKey: { $in: [HUB, OTHER_HUB] } }),
      PickerShift.deleteMany({ templateId: { $in: created.templates.map((id) => new mongoose.Types.ObjectId(id)) } }),
      ShiftTemplate.deleteMany({ _id: { $in: created.templates } }),
      PickerWorkLocation.deleteMany({ warehouseKey: { $in: [HUB, OTHER_HUB] } }),
      PickerUser.deleteMany({ _id: { $in: pickerOids } }),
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
