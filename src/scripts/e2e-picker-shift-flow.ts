/**
 * Live check of the picker shift lifecycle (BOOKED → ACTIVE → STARTED → COMPLETED)
 * against the running API and the real MongoDB.
 *
 * Run (selorg-service must be running on E2E_API_BASE):
 *   npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/e2e-picker-shift-flow.ts
 *
 * Everything it creates (one picker, a few slots on a dedicated hub key, their
 * bookings / attendance / logs) is tagged and deleted at the end, pass or fail.
 * It takes ~2.5 minutes because it waits for a real start instant to pass.
 */
import '../config/env';
import mongoose from 'mongoose';
import { io as connectSocket, Socket } from 'socket.io-client';
import { connectDB } from '../database/mongoose';
import {
  PickerActionLog, PickerAttendance, PickerShift, PickerShiftAssignment, PickerUser,
} from '../modules/picker/picker.models';
import { buildToken } from '../modules/picker/picker.auth.service';
import { syncShiftLifecycle } from '../modules/picker/picker.shift.service';
import { adminUpdatePickerShift } from '../modules/picker/picker.controller';
import { hubDayStart } from '../modules/picker/picker.format';

const API =
  process.env.E2E_API_BASE ||
  (process.env.APP_BRAND === 'sodakku' ? 'http://127.0.0.1:3334/api/v1/picker' : 'http://127.0.0.1:3333/api/v1/picker');
const ORIGIN = new URL(API).origin;
const TAG = `E2E-SHIFT-${Date.now().toString().slice(-8)}`;
const HUB = TAG.toLowerCase();
const IST_MS = 330 * 60000;

let passed = 0;
const results: string[] = [];
function check(cond: unknown, label: string, detail?: unknown): void {
  if (!cond) {
    results.push(`FAIL  ${label}`);
    throw new Error(`${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  }
  passed += 1;
  results.push(`PASS  ${label}`);
  console.log(`  ✓ ${label}`);
}

const sleepUntil = async (ms: number) => {
  const wait = ms - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
};

const hhmm = (d: Date) => {
  const s = new Date(d.getTime() + IST_MS);
  return `${String(s.getUTCHours()).padStart(2, '0')}:${String(s.getUTCMinutes()).padStart(2, '0')}`;
};
const istLabel = (d: Date) => `${hhmm(d)} IST`;

let token = '';
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: any; raw: any }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw: any = await res.json().catch(() => null);
  return { status: res.status, data: raw?.data ?? raw, raw };
}
const codeOf = (raw: any) => JSON.stringify(raw ?? {});

async function slot(name: string, startAt: Date, minutes: number, extra: Record<string, unknown> = {}) {
  const endAt = new Date(startAt.getTime() + minutes * 60000);
  return PickerShift.create({
    name: `${TAG} ${name}`,
    warehouseKey: HUB,
    date: hubDayStart(startAt),
    startTime: hhmm(startAt),
    endTime: hhmm(endAt),
    capacity: 3,
    status: 'SCHEDULED',
    workforceRole: 'picker',
    ...extra,
  });
}

async function available() {
  const r = await api('GET', '/shifts/available');
  if (r.status !== 200 || !Array.isArray(r.data)) throw new Error(`GET /shifts/available ${r.status} ${codeOf(r.raw)}`);
  return r.data as any[];
}
const find = (list: any[], id: unknown) => list.find((s) => s.id === String(id));

async function main() {
  await connectDB();
  console.log(`[${TAG}] API ${API}`);

  // Next whole minute that is at least 65 s away plays the role of "5:00 PM".
  const startA = new Date(Math.ceil((Date.now() + 65000) / 60000) * 60000);
  const now = new Date();

  const user = await PickerUser.create({
    phone: `9${String(Date.now()).slice(-9)}`,
    name: `${TAG} Picker`,
    status: 'ACTIVE',
    workforceRole: 'picker',
    currentLocationId: HUB,
    sessionToken: new mongoose.Types.ObjectId().toHexString(),
  });
  token = buildToken(user as any);

  const A = await slot('A-starts-at-T', startA, 30);
  const B = await slot('B-in-1h', new Date(startA.getTime() + 60 * 60000), 30);
  const C = await slot('C-tomorrow', new Date(startA.getTime() + 24 * 3600000), 30);
  const D = await slot('D-already-started', new Date(now.getTime() - 30 * 60000), 25);
  const E = await slot('E-missed-transition', new Date(now.getTime() - 10 * 60000), 60);

  const socketEvents: any[] = [];
  const socket: Socket = connectSocket(ORIGIN, { auth: { token }, transports: ['websocket'] });
  socket.on('shift:status', (p) => socketEvents.push(p));
  await new Promise<void>((resolve) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', () => resolve());
    setTimeout(resolve, 5000);
  });

  console.log(`\nT = ${istLabel(startA)} (slot A start). Now ${istLabel(new Date())} — booking before start:`);

  const book = await api('POST', '/shifts/select', { shiftId: String(A._id), status: 'STARTED' });
  check(book.status === 201, 'Book A before its start → 201', book.raw);
  check(book.data?.shift?.shiftStatus === 'BOOKED', 'Booking response returns BOOKED (forged status ignored)', book.data?.shift);
  check(book.data?.shift?.canStart === false, 'Booking response: canStart = false');

  const dbBooking = await PickerShiftAssignment.findOne({ userId: user._id, shiftId: A._id }).lean() as any;
  check(dbBooking?.status === 'ASSIGNED' && !dbBooking.startedAt, 'DB: assignment is ASSIGNED, no startedAt', dbBooking);
  check((await PickerShift.findById(A._id).lean() as any)?.status === 'SCHEDULED', 'DB: slot A is SCHEDULED');

  let list = await available();
  check(find(list, A._id)?.shiftStatus === 'BOOKED', 'GET /shifts/available: A is BOOKED');
  let home = await api('GET', '/home/summary');
  check(home.data?.shift?.status === 'BOOKED' && home.data?.shift?.active === false, 'GET /home/summary: BOOKED, not active', home.data?.shift);

  const early = await api('POST', `/shifts/${A._id}/start`, {});
  check(early.status === 409 && codeOf(early.raw).includes('SHIFT_NOT_STARTED_YET'), 'Start before scheduled time → 409 SHIFT_NOT_STARTED_YET', early.raw);
  const u0 = await PickerUser.findById(user._id).lean() as any;
  check(!u0.isOnline && !(await PickerShiftAssignment.exists({ userId: user._id, status: 'STARTED' })), 'Picker is not on duty (offline, no STARTED booking) → excluded from order assignment');

  check((await api('POST', '/shifts/select', { shiftId: String(B._id) })).data?.shift?.shiftStatus === 'BOOKED', 'Book B (starts in 1 h) → BOOKED');
  check((await api('POST', '/shifts/select', { shiftId: String(C._id) })).data?.shift?.shiftStatus === 'BOOKED', 'Book C (tomorrow) → BOOKED');
  const lateBook = await api('POST', '/shifts/select', { shiftId: String(D._id) });
  check(lateBook.status === 409 && codeOf(lateBook.raw).includes('SHIFT_CLOSED'), 'Book D (start already passed) → 409 SHIFT_CLOSED');

  await syncShiftLifecycle(new Date());
  const eRow = await PickerShift.findById(E._id).lean() as any;
  check(eRow?.status === 'ACTIVE' && eRow.startAt, 'Boot / restart sweep: missed slot E moved SCHEDULED → ACTIVE with startAt persisted', eRow);
  check((await PickerShift.findById(A._id).lean() as any)?.status === 'SCHEDULED', 'Same sweep leaves future slot A SCHEDULED');

  const forced = await new Promise<number>((resolve, reject) => {
    const res: any = { status: (s: number) => ({ json: () => resolve(s) }), json: () => resolve(200) };
    adminUpdatePickerShift({ params: { shiftId: String(C._id) }, body: { status: 'ACTIVE' } } as any, res, reject);
  });
  check(forced === 400 && (await PickerShift.findById(C._id).lean() as any)?.status === 'SCHEDULED', 'Admin PATCH cannot force a future slot to ACTIVE (400, still SCHEDULED)');

  await sleepUntil(startA.getTime() - 2000);
  list = await available();
  check(find(list, A._id)?.shiftStatus === 'BOOKED', `At ${istLabel(new Date())} (T − 2 s, "4:59"): A still BOOKED`, find(list, A._id));

  await sleepUntil(startA.getTime() + 1500);
  list = await available();
  const a1 = find(list, A._id);
  check(a1?.shiftStatus === 'ACTIVE' && a1?.canStart === true, `At ${istLabel(new Date())} (T + 1.5 s, "5:00"): A is ACTIVE, Start My Shift enabled`, a1);
  check(find(list, B._id)?.shiftStatus === 'BOOKED' && find(list, C._id)?.shiftStatus === 'BOOKED', 'B and C stay BOOKED — only the due shift turned ACTIVE');
  const aRow = await PickerShift.findById(A._id).lean() as any;
  check(aRow?.status === 'ACTIVE' && new Date(aRow.startAt).getTime() === startA.getTime(), 'DB: slot A is ACTIVE with startAt = scheduled instant', aRow);
  check((await PickerShiftAssignment.findById(dbBooking._id).lean() as any)?.status === 'ASSIGNED', 'DB: booking still ASSIGNED (check-in not faked)');
  home = await api('GET', '/home/summary');
  check(home.data?.shift?.status === 'ACTIVE' && home.data?.shift?.active === false, 'GET /home/summary: ACTIVE (awaiting check-in)', home.data?.shift);
  await new Promise((r) => setTimeout(r, 500));
  check(socketEvents.some((e) => e.shiftId === String(A._id)), 'Socket.IO: shift:status pushed to the picker room for A', socketEvents);

  await sleepUntil(startA.getTime() + 61000);
  check(find(await available(), A._id)?.shiftStatus === 'ACTIVE', `At ${istLabel(new Date())} (T + 61 s, "5:01"): A still ACTIVE`);

  const [s1, s2] = await Promise.all([
    api('POST', `/shifts/${A._id}/start`, {}),
    api('POST', `/shifts/${A._id}/start`, {}),
  ]);
  check(s1.status === 200 && s2.status === 200, 'Two concurrent Start requests both succeed (idempotent)', [s1.raw, s2.raw]);
  const startedRows = await PickerShiftAssignment.find({ userId: user._id, status: 'STARTED' }).lean();
  const openAttendance = await PickerAttendance.countDocuments({ userId: user._id, punchOut: null });
  check(startedRows.length === 1 && openAttendance === 1, 'DB: exactly one STARTED booking and one open attendance session', { started: startedRows.length, openAttendance });
  const u1 = await PickerUser.findById(user._id).lean() as any;
  check(u1.isOnline === true && String(u1.activeShiftId) === String(A._id), 'DB: picker online with activeShiftId = A → eligible for order assignment');
  check(find(await available(), A._id)?.shiftStatus === 'STARTED', 'GET /shifts/available: A is STARTED');

  user.sessionToken = new mongoose.Types.ObjectId().toHexString();
  await PickerUser.updateOne({ _id: user._id }, { $set: { sessionToken: user.sessionToken } });
  token = buildToken(user as any);
  home = await api('GET', '/home/summary');
  check(home.data?.shift?.status === 'STARTED' && home.data?.shift?.active === true, 'New session (re-login / app reload): server still reports STARTED', home.data?.shift);

  const lateCancel = await api('POST', '/shifts/deselect', { shiftId: String(B._id) });
  check(lateCancel.status === 409 && codeOf(lateCancel.raw).includes('CANCELLATION_WINDOW_CLOSED'), 'Cancel B inside the cut-off window → 409');
  const cancel = await api('POST', '/shifts/deselect', { shiftId: String(C._id) });
  check(cancel.status === 200 && cancel.data?.shift?.shiftStatus === null, 'Cancel C (tomorrow) → BOOKED → CANCELLED');
  check((await PickerShiftAssignment.findOne({ userId: user._id, shiftId: C._id }).lean() as any)?.status === 'CANCELLED', 'DB: C booking is CANCELLED');

  const end = await api('POST', `/shifts/${A._id}/end`, {});
  check(end.status === 200, 'End shift A → 200', end.raw);
  const aDone = await PickerShiftAssignment.findById(dbBooking._id).lean() as any;
  check(aDone?.status === 'COMPLETED' && aDone.completedAt, 'DB: A booking COMPLETED');
  check(await PickerAttendance.countDocuments({ userId: user._id, punchOut: null }) === 0, 'DB: attendance session closed');
  check(find(await available(), A._id)?.shiftStatus === 'COMPLETED', 'GET /shifts/available: A is COMPLETED');
  const endAgain = await api('POST', `/shifts/${A._id}/end`, {});
  check(endAgain.status === 404 && codeOf(endAgain.raw).includes('SHIFT_NOT_STARTED'), 'Ending twice → 404 SHIFT_NOT_STARTED (no double completion)');

  socket.close();
}

async function cleanup() {
  const user = await PickerUser.findOne({ currentLocationId: HUB }).select('_id').lean() as any;
  const shifts = await PickerShift.find({ warehouseKey: HUB }).select('_id').lean();
  await Promise.all([
    PickerShift.deleteMany({ warehouseKey: HUB }),
    PickerShiftAssignment.deleteMany({ shiftId: { $in: shifts.map((s: any) => s._id) } }),
    user ? PickerAttendance.deleteMany({ userId: user._id }) : null,
    user ? PickerActionLog.deleteMany({ userId: user._id }) : null,
    user ? PickerUser.deleteOne({ _id: user._id }) : null,
  ]);
}

main()
  .then(() => console.log(`\n[${TAG}] ALL ${passed} CHECKS PASSED`))
  .catch((err) => {
    console.error(`\n[${TAG}] FAILED after ${passed} passing checks:`, err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error('cleanup failed', e));
    await mongoose.disconnect();
    setTimeout(() => process.exit(process.exitCode ?? 0), 200);
  });
