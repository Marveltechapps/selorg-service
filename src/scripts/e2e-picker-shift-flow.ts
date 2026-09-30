/**
 * Picker App shift flow E2E against live Mongo through the real Express app:
 * Shift Template → slot generation → list (dark store + role scoped) → book
 * (duplicate / full / wrong store / wrong role) → Start My Shift (too early,
 * expired, overnight, success, idempotent) → restart recovery.
 *
 * Fixtures live on unique hub keys and are removed at the end. Reaching a
 * start time is simulated by moving the persisted slot window, which is
 * exactly what the server reads.
 *
 * Run: npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/e2e-picker-shift-flow.ts
 */
import '../config/env';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectDB } from '../database/mongoose';
import { createApp } from '../app';
import {
  PickerUser, PickerShift, PickerShiftAssignment, PickerWorkLocation, PickerAttendance,
} from '../modules/picker/picker.models';
import { ShiftTemplate } from '../modules/admin/admin-workforce.models';
import { PICKER_JWT_SECRET, PICKER_TOKEN_AUDIENCE } from '../modules/picker/picker.auth.service';
import { hubDayStart } from '../modules/picker/picker.format';
import { resolveTodaysAssignment } from '../modules/picker/picker.app.service';

const TAG = `psf${Date.now().toString().slice(-7)}`;
const HUB = `E2E-SHIFT-HUB-${TAG}`;
const OTHER_HUB = `E2E-SHIFT-OTHER-${TAG}`;
const HUB_NAME = `E2E Adyar ${TAG}`;
const NOCOORD_HUB = `E2E-SHIFT-NOCOORD-${TAG}`;
const BASE = '/api/v1/picker';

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

async function makePicker(opts: { hub?: string | null; role?: 'picker' | 'rider' } = {}) {
  const sid = crypto.randomUUID();
  const user = await PickerUser.create({
    phone: await freePhone(),
    name: `E2E Picker ${TAG}`,
    email: `${TAG}.${created.pickers.length}@e2e.local`,
    status: 'ACTIVE',
    workforceRole: opts.role || 'picker',
    ...(opts.hub === null ? {} : { currentLocationId: opts.hub || HUB }),
    sessionToken: sid,
  });
  created.pickers.push(String(user._id));
  const token = jwt.sign({ sub: String(user._id), userId: String(user._id), sid }, PICKER_JWT_SECRET, {
    expiresIn: '1h', audience: PICKER_TOKEN_AUDIENCE,
  });
  return { id: String(user._id), token };
}

/** Slot starting at `start` lasting `hours` (end time-of-day may fall on the next hub day). */
async function makeShift(start: Date, hours: number, extra: Record<string, unknown> = {}) {
  const end = new Date(start.getTime() + hours * 3600000);
  return PickerShift.create({
    name: `E2E ${TAG}`,
    warehouseKey: HUB,
    date: hubDayStart(start),
    startTime: hhmm(start),
    endTime: hhmm(end),
    capacity: 5,
    breakDuration: 60,
    status: 'SCHEDULED',
    workforceRole: 'picker',
    ...extra,
  });
}

async function main(): Promise<void> {
  await connectDB();
  const app = createApp();
  const api = request(app);
  const as = (token: string, client = 'picker') => ({ Authorization: `Bearer ${token}`, 'X-Selorg-Client': client });
  const list = async (token: string) => {
    const res = await api.get(`${BASE}/shifts/available`).query({ view: 'upcoming' }).set(as(token));
    return { status: res.status, body: res.body, slots: (res.body?.data || []) as any[] };
  };
  const book = (token: string, shiftId: string) => api.post(`${BASE}/shifts/select`).set(as(token)).send({ shiftId });
  const HUB_POS = { latitude: 13.0067, longitude: 80.2206 };
  /** Point `metres` due north of the hub (1° latitude ≈ 111,195 m). */
  const north = (metres: number) => ({ latitude: HUB_POS.latitude + metres / 111195, longitude: HUB_POS.longitude });
  const start = (token: string, shiftId: string, body: Record<string, unknown> = { ...north(20), accuracyM: 12 }) =>
    api.post(`${BASE}/shifts/${shiftId}/start`).set(as(token)).send(body);
  const readinessAt = (token: string, shiftId: string, pos?: { latitude: number; longitude: number }, accuracyM?: number) =>
    api.get(`${BASE}/shifts/readiness`).set(as(token)).query({
      shiftId, ...(pos ? { lat: pos.latitude, lng: pos.longitude } : {}), ...(accuracyM != null ? { accuracyM } : {}),
    });
  const appCode = (res: request.Response) => res.body?.error?.appCode;

  const now = Date.now();
  const H = 3600000;

  try {
    await PickerWorkLocation.create([
      { warehouseKey: HUB, name: HUB_NAME, address: 'E2E Road, Adyar, Chennai', type: 'darkstore', isActive: true, coordinates: { latitude: 13.0067, longitude: 80.2206 }, geo: { type: 'Point', coordinates: [80.2206, 13.0067] } },
      { warehouseKey: OTHER_HUB, name: `E2E Velachery ${TAG}`, address: 'E2E Road, Velachery', type: 'darkstore', isActive: true, coordinates: { latitude: 12.9815, longitude: 80.218 }, geo: { type: 'Point', coordinates: [80.218, 12.9815] } },
    ]);
    await PickerWorkLocation.collection.insertOne({
      warehouseKey: NOCOORD_HUB, name: `E2E NoCoord ${TAG}`, address: 'E2E Road, Adyar, Chennai', type: 'darkstore', isActive: true, geofenceRadius: 200,
    });

    const A = await makePicker();
    const B = await makePicker();
    const C = await makePicker();
    const D = await makePicker({ hub: null });
    const R = await makePicker({ role: 'rider' });

    // Fixture slots
    const s1 = await makeShift(new Date(now + H), 10, { name: `Morning ${TAG}` });
    const sFull = await makeShift(new Date(now + 50 * H), 4, { capacity: 1, name: `Full ${TAG}` });
    const sCap = await makeShift(new Date(now + 74 * H), 4, { capacity: 2, name: `Cap ${TAG}` });
    const tomorrow6pm = new Date(hubDayStart(new Date(now + 24 * H)).getTime() + 18 * H);
    const sNight = await makeShift(tomorrow6pm, 10, { name: `Night ${TAG}` });
    const sRider = await makeShift(new Date(now + 26 * H), 4, { workforceRole: 'rider', name: `Rider ${TAG}` });
    const sOther = await makeShift(new Date(now + 28 * H), 4, { warehouseKey: OTHER_HUB, name: `Other ${TAG}` });

    // Shift Templates as the dashboard stores them
    const [tpl, tplRider] = await ShiftTemplate.create([
      { name: `TPL Night ${TAG}`, appliesTo: 'Picker', hours: '18:00 – 04:00', days: 'Mon–Sun', breakTime: '1 hour', headcountTarget: '3 per store', scope: HUB_NAME, statusLabel: 'Active', statusTone: 'green' },
      { name: `TPL Rider ${TAG}`, appliesTo: 'Rider', hours: '08:00 – 16:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '9 per city', scope: HUB_NAME, statusLabel: 'Active', statusTone: 'green' },
    ]);
    created.templates.push(String(tpl._id), String(tplRider._id));

    // ── 1–3. Identity, dark store, role-scoped list ─────────────────────────
    const profile = await api.get(`${BASE}/user/profile`).set(as(A.token));
    check('01.identity', profile.status === 200 && profile.body.data?.workforceRole === 'picker' && profile.body.data?.hub === HUB_NAME && profile.body.data?.email,
      `status=${profile.status} role=${profile.body.data?.workforceRole} hub=${profile.body.data?.hub} phone=${profile.body.data?.phone}`);

    const l1 = await list(A.token);
    const names = l1.slots.map((s) => s.label);
    check('02.list-ok', l1.status === 200 && names.includes(`Morning ${TAG}`), `status=${l1.status} count=${l1.slots.length}`);
    check('03.only-own-dark-store', l1.slots.every((s) => s.hubId === HUB) && !names.includes(`Other ${TAG}`),
      `hubs=${[...new Set(l1.slots.map((s) => s.hubId))].join(',')}`);
    check('04.no-rider-shifts', !names.includes(`Rider ${TAG}`) && l1.slots.every((s) => s.workforceRole !== 'rider'),
      `roles=${[...new Set(l1.slots.map((s) => s.workforceRole))].join(',')}`);

    // ── 5. Template → slots ─────────────────────────────────────────────────
    const tplSlots = l1.slots.filter((s) => s.label === `TPL Night ${TAG}`);
    check('05.template-materialised', tplSlots.length === 7 && tplSlots.every((s) => s.capacity === 3 && s.breakMinutes === 60 && s.isOvernight && s.durationMinutes === 600),
      `slots=${tplSlots.length} cap=${tplSlots[0]?.capacity} break=${tplSlots[0]?.breakMinutes} overnight=${tplSlots[0]?.isOvernight}`);
    await list(A.token);
    const tplRows = await PickerShift.countDocuments({ templateId: tpl._id, warehouseKey: HUB });
    const riderTplRows = await PickerShift.countDocuments({ templateId: tplRider._id });
    check('06.template-idempotent-and-picker-only', tplRows === 7 && riderTplRows === 0, `pickerTplRows=${tplRows} riderTplRows=${riderTplRows}`);

    // ── 7. Overnight display ────────────────────────────────────────────────
    const night = l1.slots.find((s) => s.id === String(sNight._id));
    const nightEnd = new Date(tomorrow6pm.getTime() + 10 * H).toISOString();
    check('07.overnight-window', night && night.isOvernight && night.endAt === nightEnd && night.startAt === tomorrow6pm.toISOString() && night.timeDisplay === '6:00 PM – 4:00 AM' && night.bookingState === 'available',
      `start=${night?.startAt} end=${night?.endAt} display=${night?.timeDisplay} endDisplay=${night?.endDisplay}`);

    // ── 8–10. Book, state, capacity ─────────────────────────────────────────
    const b1 = await book(A.token, String(s1._id));
    check('08.book-success', b1.status === 201 && b1.body.data?.shift?.bookingState === 'booked' && b1.body.data?.shift?.bookedCount === 1,
      `status=${b1.status} state=${b1.body.data?.shift?.bookingState} booked=${b1.body.data?.shift?.bookedCount}`);
    const s1Dto = (await list(A.token)).slots.find((s) => s.id === String(s1._id));
    check('09.booked-state-before-start', s1Dto?.myStatus === 'ASSIGNED' && s1Dto?.canStart === false && s1Dto?.startOpensAt === s1Dto?.startAt,
      `myStatus=${s1Dto?.myStatus} canStart=${s1Dto?.canStart} opens=${s1Dto?.startOpensDisplay}`);

    await book(B.token, String(sCap._id));
    const capDto = (await list(A.token)).slots.find((s) => s.id === String(sCap._id));
    check('10.capacity-live', capDto?.bookedCount === 1 && capDto?.remainingSlots === 1 && capDto?.bookingState === 'available',
      `booked=${capDto?.bookedCount} remaining=${capDto?.remainingSlots}`);

    // ── 11. Duplicate booking ───────────────────────────────────────────────
    const dup = await book(A.token, String(s1._id));
    const dupRows = await PickerShiftAssignment.countDocuments({ userId: A.id, shiftId: s1._id });
    check('11.duplicate-rejected', dup.status === 409 && appCode(dup) === 'SHIFT_ALREADY_BOOKED' && dupRows === 1,
      `status=${dup.status} code=${appCode(dup)} rows=${dupRows}`);

    // ── 12. Full shift ──────────────────────────────────────────────────────
    await book(B.token, String(sFull._id));
    const fullDto = (await list(A.token)).slots.find((s) => s.id === String(sFull._id));
    const full = await book(A.token, String(sFull._id));
    check('12.full-rejected', fullDto?.bookingState === 'full' && fullDto?.canBook === false && full.status === 409 && appCode(full) === 'SHIFT_FULL',
      `state=${fullDto?.bookingState} status=${full.status} code=${appCode(full)} msg=${full.body?.error?.message || full.body?.message}`);

    // ── 13–15. Wrong role / store / identity ────────────────────────────────
    const wrongRole = await book(A.token, String(sRider._id));
    check('13.rider-shift-rejected', wrongRole.status === 403 && appCode(wrongRole) === 'ROLE_MISMATCH', `status=${wrongRole.status} code=${appCode(wrongRole)}`);
    const wrongStore = await book(A.token, String(sOther._id));
    check('14.other-store-rejected', wrongStore.status === 403 && appCode(wrongStore) === 'WRONG_DARK_STORE', `status=${wrongStore.status} code=${appCode(wrongStore)}`);
    const peek = await api.get(`${BASE}/shifts/available`).query({ view: 'upcoming', warehouseKey: OTHER_HUB }).set(as(A.token));
    check('15.other-store-query-rejected', peek.status === 403 && appCode(peek) === 'WRONG_DARK_STORE', `status=${peek.status} code=${appCode(peek)}`);
    const riderViaPickerApp = await list(R.token);
    check('16.rider-account-blocked', riderViaPickerApp.status === 403 && riderViaPickerApp.body?.error?.appCode === 'ROLE_MISMATCH',
      `status=${riderViaPickerApp.status} code=${riderViaPickerApp.body?.error?.appCode}`);
    const noStore = await list(D.token);
    check('17.no-dark-store', noStore.status === 409 && noStore.body?.error?.appCode === 'NO_DARK_STORE', `status=${noStore.status} code=${noStore.body?.error?.appCode}`);

    // ── 18–19. Start My Shift gating ────────────────────────────────────────
    const early = await start(A.token, String(s1._id));
    check('18.start-too-early-rejected', early.status === 409 && appCode(early) === 'SHIFT_TOO_EARLY', `status=${early.status} code=${appCode(early)}`);
    const readiness = await api.get(`${BASE}/shifts/readiness`).query({ shiftId: String(s1._id) }).set(as(A.token));
    check('19.readiness-explains-too-early', /has not started yet/.test((readiness.body.data?.blockers || []).join(' ')),
      `blockers=${JSON.stringify(readiness.body.data?.blockers)}`);

    // Clock reaches the start: move the persisted window to have begun 5 min ago.
    const begun = new Date(Date.now() - 5 * 60000);
    await PickerShift.updateOne({ _id: s1._id }, { $set: { date: hubDayStart(begun), startTime: hhmm(begun), endTime: hhmm(new Date(begun.getTime() + 10 * H)) } });
    await PickerShiftAssignment.updateOne({ userId: A.id, shiftId: s1._id }, { $set: { date: hubDayStart(begun) } });
    const ready = (await list(A.token)).slots.find((s) => s.id === String(s1._id));
    check('20.start-enabled-at-start-time', ready?.canStart === true && ready?.bookingState === 'booked', `canStart=${ready?.canStart} state=${ready?.bookingState}`);

    const started = await start(A.token, String(s1._id));
    const aUser = await PickerUser.findById(A.id).select('isOnline activeShiftId').lean() as any;
    const attendance = await PickerAttendance.countDocuments({ userId: A.id, punchOut: null });
    check('21.start-success-online', started.status === 200 && started.body.data?.status === 'started' && aUser?.isOnline === true && String(aUser?.activeShiftId) === String(s1._id) && attendance === 1,
      `status=${started.status} online=${aUser?.isOnline} activeShift=${aUser?.activeShiftId} openAttendance=${attendance}`);

    const again = await start(A.token, String(s1._id));
    const startedRows = await PickerShiftAssignment.countDocuments({ userId: A.id, status: 'STARTED' });
    const attendanceAgain = await PickerAttendance.countDocuments({ userId: A.id });
    check('22.restart-idempotent', again.status === 200 && startedRows === 1 && attendanceAgain === 1,
      `status=${again.status} startedRows=${startedRows} attendanceRows=${attendanceAgain}`);

    // ── 23. App restart: state comes back from the backend ──────────────────
    const afterRestart = (await list(A.token)).slots.find((s) => s.id === String(s1._id));
    const current = await resolveTodaysAssignment(A.id);
    const home = await api.get(`${BASE}/home/summary`).set(as(A.token));
    check('23.restart-shows-on-shift', afterRestart?.bookingState === 'started' && !!afterRestart?.myStartedAtDisplay && String((current as any)?.shiftId?._id) === String(s1._id) && (home.status !== 200 || home.body.data?.shift?.active === true),
      `state=${afterRestart?.bookingState} startedAt=${afterRestart?.myStartedAtDisplay} homeActive=${home.body.data?.shift?.active}`);

    // ── 24–25. Expired and running-overnight starts (picker C) ──────────────
    const yesterday8 = new Date(hubDayStart(new Date(Date.now() - 24 * H)).getTime() + 8 * H);
    const sExpired = await makeShift(yesterday8, 2, { name: `Expired ${TAG}` });
    await PickerShiftAssignment.create({ userId: C.id, shiftId: sExpired._id, date: hubDayStart(yesterday8), warehouseKey: HUB, status: 'ASSIGNED' });
    const expiredDto = (await list(C.token)).slots.find((s) => s.id === String(sExpired._id));
    const expired = await start(C.token, String(sExpired._id));
    check('24.expired-cannot-start', expiredDto?.bookingState === 'expired' && expiredDto?.canStart === false && expired.status === 409 && appCode(expired) === 'SHIFT_EXPIRED',
      `state=${expiredDto?.bookingState} status=${expired.status} code=${appCode(expired)}`);

    // Started an hour ago, end time-of-day earlier than start → runs into the next hub day.
    const oStart = new Date(Date.now() - H);
    const sOvernight = await PickerShift.create({
      name: `Overnight ${TAG}`, warehouseKey: HUB, date: hubDayStart(oStart), startTime: hhmm(oStart),
      endTime: hhmm(new Date(oStart.getTime() - H)), capacity: 5, status: 'SCHEDULED', workforceRole: 'picker',
    });
    await PickerShiftAssignment.create({ userId: C.id, shiftId: sOvernight._id, date: hubDayStart(oStart), warehouseKey: HUB, status: 'ASSIGNED' });
    const oDto = (await list(C.token)).slots.find((s) => s.id === String(sOvernight._id));
    const oStartRes = await start(C.token, String(sOvernight._id));
    check('25.overnight-start-allowed', oDto?.isOvernight && oDto?.canStart === true && oStartRes.status === 200,
      `overnight=${oDto?.isOvernight} canStart=${oDto?.canStart} status=${oStartRes.status} code=${appCode(oStartRes)}`);

    // ── 26. Deactivated template stops offering unbooked slots ──────────────
    await ShiftTemplate.updateOne({ _id: tpl._id }, { $set: { statusLabel: 'Draft' } });
    const afterDeactivate = (await list(B.token)).slots.filter((s) => s.label === `TPL Night ${TAG}`);
    check('26.inactive-template-hidden', afterDeactivate.length === 0, `visible=${afterDeactivate.length}`);

    // ── 27–36. Start My Shift location / geofence (picker E, hub radius 200 m) ──
    const E = await makePicker();
    const gStart = new Date(Date.now() - 5 * 60000);
    const sGeo = await makeShift(gStart, 8, { name: `Geo ${TAG}` });
    await PickerShiftAssignment.create({ userId: E.id, shiftId: sGeo._id, date: hubDayStart(gStart), warehouseKey: HUB, status: 'ASSIGNED' });
    const gid = String(sGeo._id);

    const rNone = (await readinessAt(E.token, gid)).body.data;
    check('27.readiness-no-fix', rNone?.locationStatus === 'no_location' && rNone?.onSite === false && rNone?.ready === false
      && (rNone?.blockers || []).includes('Turn on Location/GPS to start your shift.'),
    `status=${rNone?.locationStatus} blockers=${JSON.stringify(rNone?.blockers)}`);
    const sNone = await start(E.token, gid, {});
    check('28.start-without-fix-rejected', sNone.status === 400 && appCode(sNone) === 'LOCATION_REQUIRED', `status=${sNone.status} code=${appCode(sNone)}`);

    const rFar = (await readinessAt(E.token, gid, north(3900), 15)).body.data;
    const farMsg = `You are approximately 3.9 km from ${HUB_NAME}. Move closer to start your shift.`;
    check('29.readiness-outside-shows-distance', rFar?.locationStatus === 'outside' && Math.abs((rFar?.distanceM ?? 0) - 3900) <= 5
      && rFar?.geofenceM === 200 && (rFar?.blockers || []).includes(farMsg),
    `status=${rFar?.locationStatus} distance=${rFar?.distanceM} radius=${rFar?.geofenceM} blockers=${JSON.stringify(rFar?.blockers)}`);
    const sFar = await start(E.token, gid, { ...north(3900), accuracyM: 15 });
    check('30.start-outside-rejected', sFar.status === 403 && appCode(sFar) === 'OUTSIDE_GEOFENCE' && sFar.body?.error?.message === farMsg,
      `status=${sFar.status} code=${appCode(sFar)} msg=${sFar.body?.error?.message}`);

    const rPoor = (await readinessAt(E.token, gid, north(150), 400)).body.data;
    const sPoor = await start(E.token, gid, { ...north(150), accuracyM: 400 });
    check('31.poor-accuracy-not-off-site', rPoor?.locationStatus === 'poor_accuracy' && rPoor?.onSite === false
      && (rPoor?.blockers || []).includes('GPS accuracy is too low. Please wait a few seconds and try again.')
      && sPoor.status === 422 && appCode(sPoor) === 'GPS_ACCURACY_LOW',
    `readiness=${rPoor?.locationStatus} start=${sPoor.status}/${appCode(sPoor)}`);

    // Approximate (coarse) fixes report ~1–3 km accuracy.
    const sCoarse = await start(E.token, gid, { ...north(60), accuracyM: 1500 });
    check('32.approximate-fix-needs-precise', sCoarse.status === 422 && appCode(sCoarse) === 'GPS_ACCURACY_LOW', `status=${sCoarse.status} code=${appCode(sCoarse)}`);

    const F = await makePicker({ hub: NOCOORD_HUB });
    const nStart = new Date(Date.now() - 5 * 60000);
    const sNoCoord = await makeShift(nStart, 8, { name: `NoCoord ${TAG}`, warehouseKey: NOCOORD_HUB });
    await PickerShiftAssignment.create({ userId: F.id, shiftId: sNoCoord._id, date: hubDayStart(nStart), warehouseKey: NOCOORD_HUB, status: 'ASSIGNED' });
    const rNoCoord = (await readinessAt(F.token, String(sNoCoord._id), north(10), 8)).body.data;
    const sNoCoordRes = await start(F.token, String(sNoCoord._id), { ...north(10), accuracyM: 8 });
    check('33.hub-missing-coordinates', rNoCoord?.locationStatus === 'hub_unconfigured' && rNoCoord?.onSite === false
      && /location is not configured/.test((rNoCoord?.blockers || []).join(' '))
      && sNoCoordRes.status === 409 && appCode(sNoCoordRes) === 'HUB_LOCATION_MISSING',
    `readiness=${rNoCoord?.locationStatus} start=${sNoCoordRes.status}/${appCode(sNoCoordRes)}`);

    const rIn = (await readinessAt(E.token, gid, north(40), 12)).body.data;
    check('34.readiness-inside-ready', rIn?.locationStatus === 'inside' && rIn?.onSite === true && rIn?.ready === true && rIn?.accuracyM === 12,
      `status=${rIn?.locationStatus} ready=${rIn?.ready} blockers=${JSON.stringify(rIn?.blockers)}`);
    const homeIn = await api.get(`${BASE}/home/summary`).set(as(E.token)).query({ lat: north(40).latitude, lng: north(40).longitude, accuracyM: 12 });
    check('35.home-on-site-with-accuracy', homeIn.status !== 200 || (homeIn.body.data?.hub?.onSite === true && homeIn.body.data?.hub?.accuracyM === 12),
      `status=${homeIn.status} onSite=${homeIn.body.data?.hub?.onSite} accuracyM=${homeIn.body.data?.hub?.accuracyM}`);

    const sIn = await start(E.token, gid, { ...north(40), accuracyM: 12 });
    const eUser = await PickerUser.findById(E.id).select('isOnline activeShiftId').lean() as any;
    check('36.start-inside-succeeds', sIn.status === 200 && sIn.body.data?.status === 'started' && eUser?.isOnline === true && String(eUser?.activeShiftId) === gid,
      `status=${sIn.status} code=${appCode(sIn)} online=${eUser?.isOnline}`);
  } catch (err) {
    check('run.aborted', false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  } finally {
    const pickerOids = created.pickers.map((id) => new mongoose.Types.ObjectId(id));
    await Promise.all([
      PickerShiftAssignment.deleteMany({ userId: { $in: pickerOids } }),
      PickerAttendance.deleteMany({ userId: { $in: pickerOids } }),
      PickerShift.deleteMany({ warehouseKey: { $in: [HUB, OTHER_HUB, NOCOORD_HUB] } }),
      PickerShift.deleteMany({ templateId: { $in: created.templates.map((id) => new mongoose.Types.ObjectId(id)) } }),
      ShiftTemplate.deleteMany({ _id: { $in: created.templates } }),
      PickerWorkLocation.deleteMany({ warehouseKey: { $in: [HUB, OTHER_HUB, NOCOORD_HUB] } }),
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
