/**
 * HSD (handheld) Picker-only auth / identity / profile / order-isolation E2E
 * against live Mongo through the real Express app. Uses short-lived, tagged
 * fixture accounts that are removed at the end. OTPs are seeded directly into
 * the HSD OTP store so no SMS / email is sent.
 *
 * Run: npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/e2e-hsd-auth.ts
 */
import '../config/env';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { connectDB } from '../database/mongoose';
import { createApp } from '../app';
import { PickerUser } from '../modules/picker/picker.models';
import {
  HHDUser,
  HHDOrder,
  HHDOTP,
  HHDRefreshToken,
  ensureHhdUserIndexes,
} from '../modules/hhd/hhd.models';
import { createOTP } from '../modules/hhd/hhd.otp.service';
import { verifyHsdAccessToken } from '../modules/hhd/hhd.access.service';

const TAG = `hsde2e${Date.now().toString().slice(-7)}`;
const OTP = '4821';
const BASE = '/api/v1/hhd';

type Result = { id: string; pass: boolean; detail: string };
const results: Result[] = [];

function check(id: string, cond: unknown, detail: string): void {
  results.push({ id, pass: Boolean(cond), detail });
}

async function freePhone(): Promise<string> {
  for (;;) {
    const p = `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    const taken =
      (await PickerUser.exists({ phone: p })) || (await HHDUser.exists({ mobile: p }));
    if (!taken) return p;
  }
}

async function main() {
  await connectDB();
  await ensureHhdUserIndexes();
  const app = createApp();
  const api = request(app);

  const created = { pickers: [] as string[], hhds: [] as string[], identifiers: [] as string[] };

  const mkPicker = async (label: string, extra: Record<string, unknown>) => {
    const phone = await freePhone();
    // Stored with mixed case on purpose: picker_users does not lower-case email.
    const stored = `${TAG}.${label}@hsd-e2e.test`;
    const email = stored.toLowerCase();
    const doc = await PickerUser.create({ phone, email: stored, name: `E2E ${label} ${TAG}`, ...extra });
    created.pickers.push(String(doc._id));
    created.identifiers.push(phone, email);
    return { id: String(doc._id), phone, email, name: `E2E ${label} ${TAG}` };
  };

  const verify = async (identity: { mobile?: string; email?: string }) => {
    const identifier = identity.mobile ?? identity.email!;
    await createOTP(identifier, identity.mobile ? 'sms' : 'email', OTP);
    return api
      .post(`${BASE}/auth/verify-otp`)
      .send(identity.mobile ? { phone: identity.mobile, otp: OTP } : { email: identity.email, otp: OTP });
  };

  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  try {
    const A = await mkPicker('pickerA', { status: 'ACTIVE', workforceRole: 'picker' });
    const B = await mkPicker('pickerB', { status: 'ACTIVE', workforceRole: 'picker' });
    const R = await mkPicker('rider', { status: 'ACTIVE', workforceRole: 'rider' });
    const L = await mkPicker('legacy', { status: 'ACTIVE' });
    const S = await mkPicker('suspended', { status: 'SUSPENDED', workforceRole: 'picker' });
    const V = await mkPicker('supervisor', { status: 'ACTIVE', workforceRole: 'picker' });

    // Old-bug state: separate HSD rows auto-created per login channel for Picker A.
    const dupPhone = await HHDUser.create({ mobile: A.phone, role: 'picker', isActive: true });
    const dupEmail = await HHDUser.create({ email: A.email, role: 'picker', isActive: true });
    // An HSD supervisor account sharing a Picker's phone.
    const supHhd = await HHDUser.create({ mobile: V.phone, role: 'supervisor', isActive: true });
    created.hhds.push(String(dupPhone._id), String(dupEmail._id), String(supHhd._id));

    // ── TEST 1: Picker A login + profile + identity ──────────────────────────
    const aEmail = await verify({ email: A.email });
    check('T1.email-login', aEmail.status === 200, `status=${aEmail.status} ${aEmail.body?.message ?? ''}`);
    const aPhone = await verify({ mobile: A.phone });
    check('T1.phone-login', aPhone.status === 200, `status=${aPhone.status} ${aPhone.body?.message ?? ''}`);
    const aUser = aPhone.body?.data?.user ?? {};
    const aToken: string = aPhone.body?.data?.token;
    const aRefresh: string = aPhone.body?.data?.refreshToken;
    check(
      'T1.phone+email-same-account',
      aEmail.body?.data?.user?.id === aUser.id && aUser.id === String(dupPhone._id),
      `email→${aEmail.body?.data?.user?.id} phone→${aUser.id} expected ${dupPhone._id}`,
    );
    check(
      'T1.login-identity',
      aUser.name === A.name && aUser.email === A.email && aUser.mobile === A.phone && aUser.role === 'picker' && aUser.pickerId === A.id,
      JSON.stringify({ name: aUser.name, email: aUser.email, mobile: aUser.mobile, role: aUser.role, pickerId: aUser.pickerId }),
    );
    const linked = await PickerUser.findById(A.id).select('hhdUserId').lean<{ hhdUserId?: unknown }>();
    check('T1.picker-linked', String(linked?.hhdUserId) === aUser.id, `hhdUserId=${linked?.hhdUserId}`);
    const dupEmailAfter = await HHDUser.findById(dupEmail._id).lean<{ email?: string }>();
    check('T1.duplicate-released', !dupEmailAfter?.email, `dup email=${dupEmailAfter?.email}`);

    const oldEmailToken = aEmail.body?.data?.token;
    const stale = await api.get(`${BASE}/users/profile`).set(bearer(oldEmailToken));
    check('T1.previous-session-revoked', stale.status === 401, `status=${stale.status}`);

    const me = await api.get(`${BASE}/auth/me`).set(bearer(aToken));
    const prof = await api.get(`${BASE}/users/profile?sync=1`).set(bearer(aToken));
    const p = prof.body?.data ?? {};
    check('T1.first-protected-call', me.status === 200 && prof.status === 200, `me=${me.status} profile=${prof.status}`);
    check(
      'T1.profile-is-picker-A',
      p.id === aUser.id && p.name === A.name && p.email === A.email && p.mobile === A.phone && p.role === 'picker',
      JSON.stringify({ id: p.id, name: p.name, email: p.email, mobile: p.mobile }),
    );

    // ── TEST 2: logout A → login B, identity + order isolation ──────────────
    const bLogin = await verify({ mobile: B.phone });
    const bToken: string = bLogin.body?.data?.token;
    const bRefresh: string = bLogin.body?.data?.refreshToken;
    const bUser = bLogin.body?.data?.user ?? {};
    created.hhds.push(bUser.id);
    check('T2.B-login', bLogin.status === 200 && bUser.id && bUser.id !== aUser.id, `status=${bLogin.status} id=${bUser.id}`);

    await HHDOrder.create([
      { orderId: `${TAG}-A`, userId: aUser.id, zone: 'Zone A', itemCount: 1, status: 'picking' },
      { orderId: `${TAG}-B`, userId: bUser.id, zone: 'Zone A', itemCount: 1, status: 'picking' },
    ]);
    const aOrders = await api.get(`${BASE}/orders`).set(bearer(aToken));
    const aIds = (aOrders.body?.data ?? []).map((o: { id: string }) => o.id);
    check('T1.orders-only-A', aIds.includes(`${TAG}-A`) && !aIds.includes(`${TAG}-B`), `A sees ${aIds.join(',')}`);
    const aPeek = await api.get(`${BASE}/orders/${TAG}-B`).set(bearer(aToken));
    check('T1.cannot-open-B-order', aPeek.status === 403, `status=${aPeek.status}`);

    const out = await api.post(`${BASE}/auth/logout`).set(bearer(aToken)).send({ refreshToken: aRefresh });
    check('T2.A-logout', out.status === 200, `status=${out.status}`);
    const afterOut = await api.get(`${BASE}/users/profile`).set(bearer(aToken));
    check('T2.A-token-dead', afterOut.status === 401, `status=${afterOut.status}`);
    const aRefreshAfter = await api.post(`${BASE}/auth/refresh`).send({ refreshToken: aRefresh });
    check('T2.A-refresh-dead', aRefreshAfter.status === 401, `status=${aRefreshAfter.status}`);

    const bProf = (await api.get(`${BASE}/users/profile`).set(bearer(bToken))).body?.data ?? {};
    check(
      'T2.profile-is-picker-B',
      bProf.id === bUser.id && bProf.name === B.name && bProf.email === B.email && bProf.mobile === B.phone,
      JSON.stringify({ id: bProf.id, name: bProf.name, email: bProf.email, mobile: bProf.mobile }),
    );
    check(
      'T2.no-A-data-in-B',
      !JSON.stringify(bProf).includes(A.phone) && !JSON.stringify(bProf).includes(A.email),
      'B profile has no A identifiers',
    );
    const bOrders = await api.get(`${BASE}/orders`).set(bearer(bToken));
    const bIds = (bOrders.body?.data ?? []).map((o: { id: string }) => o.id);
    check('T2.orders-only-B', bIds.includes(`${TAG}-B`) && !bIds.includes(`${TAG}-A`), `B sees ${bIds.join(',')}`);

    // ── TEST 3: Rider ────────────────────────────────────────────────────────
    const rSend = await api.post(`${BASE}/auth/send-otp`).send({ phone: R.phone });
    check('T3.rider-send-otp', rSend.status === 403 && rSend.body?.error?.appCode === 'HSD_ROLE_FORBIDDEN', `status=${rSend.status} ${rSend.body?.message}`);
    check('T3.rider-message', rSend.body?.message === 'Access denied. HSD is available only for Picker users.', rSend.body?.message);
    const rVerify = await verify({ mobile: R.phone });
    check('T3.rider-verify', rVerify.status === 403 && !rVerify.body?.data?.token, `status=${rVerify.status}`);

    // ── TEST 4: Admin / supervisor ──────────────────────────────────────────
    const vVerify = await verify({ mobile: V.phone });
    check('T4.hsd-supervisor-refused', vVerify.status === 403 && vVerify.body?.error?.appCode === 'HSD_ROLE_FORBIDDEN', `status=${vVerify.status} ${vVerify.body?.error?.appCode}`);
    const adminSend = await api.post(`${BASE}/auth/send-otp`).send({ email: `${TAG}.admin@hsd-e2e.test` });
    check('T4.non-picker-admin-refused', adminSend.status === 404 && adminSend.body?.error?.appCode === 'HSD_ACCOUNT_NOT_FOUND', `status=${adminSend.status}`);

    // ── TEST 5: missing role / inactive ─────────────────────────────────────
    const lSend = await api.post(`${BASE}/auth/send-otp`).send({ phone: L.phone });
    check('T5.missing-role-refused', lSend.status === 403 && lSend.body?.error?.appCode === 'HSD_ROLE_FORBIDDEN', `status=${lSend.status}`);
    const lVerify = await verify({ mobile: L.phone });
    check('T5.missing-role-verify', lVerify.status === 403, `status=${lVerify.status}`);
    const sSend = await api.post(`${BASE}/auth/send-otp`).send({ phone: S.phone });
    check('T5.inactive-refused', sSend.status === 403 && sSend.body?.error?.appCode === 'USER_INACTIVE', `status=${sSend.status}`);
    const unknownSend = await api.post(`${BASE}/auth/send-otp`).send({ phone: await freePhone() });
    check('T5.unknown-refused', unknownSend.status === 404, `status=${unknownSend.status}`);

    // ── TEST 6: expired / invalid / wrong-audience tokens ───────────────────
    const secret = process.env.JWT_SECRET as string;
    const bHhd = await HHDUser.findById(bUser.id).lean<{ sessionToken?: string }>();
    const expired = jwt.sign({ id: bUser.id, sid: bHhd?.sessionToken, typ: 'hhd', role: 'picker', exp: Math.floor(Date.now() / 1000) - 60 }, secret);
    const e1 = await api.get(`${BASE}/users/profile`).set(bearer(expired));
    check('T6.expired', e1.status === 401 && e1.body?.error?.appCode === 'SESSION_EXPIRED', `status=${e1.status} ${e1.body?.error?.appCode}`);
    const e2 = await api.get(`${BASE}/users/profile`).set(bearer('not-a-jwt'));
    check('T6.garbage', e2.status === 401, `status=${e2.status}`);
    const noTyp = jwt.sign({ id: bUser.id, sid: bHhd?.sessionToken }, secret, { expiresIn: '5m' });
    const e3 = await api.get(`${BASE}/users/profile`).set(bearer(noTyp));
    check('T6.no-audience', e3.status === 401 && e3.body?.error?.appCode === 'AUTH_WRONG_AUDIENCE', `status=${e3.status} ${e3.body?.error?.appCode}`);
    const e4 = await api.get(`${BASE}/users/profile`);
    check('T6.no-token', e4.status === 401, `status=${e4.status}`);

    // ── Profile identity is read-only on HSD ────────────────────────────────
    const put1 = await api.put(`${BASE}/users/profile`).set(bearer(bToken)).send({ email: A.email });
    check('P.identity-read-only', put1.status === 403 && put1.body?.error?.appCode === 'IDENTITY_READ_ONLY', `status=${put1.status}`);
    const put2 = await api.put(`${BASE}/users/profile`).set(bearer(bToken)).send({ name: B.name, email: B.email, mobile: B.phone });
    check('P.unchanged-identity-accepted', put2.status === 200 && put2.body?.data?.email === B.email, `status=${put2.status}`);

    // ── Role change mid-session: Picker B becomes a Rider ───────────────────
    await PickerUser.updateOne({ _id: B.id }, { $set: { workforceRole: 'rider' } });
    const r1 = await api.get(`${BASE}/orders`).set(bearer(bToken));
    check('R.rider-token-rejected-by-api', r1.status === 403 && r1.body?.error?.appCode === 'HSD_ROLE_FORBIDDEN', `status=${r1.status}`);
    const r2 = await api.post(`${BASE}/auth/refresh`).send({ refreshToken: bRefresh });
    check('R.rider-refresh-rejected', r2.status === 403, `status=${r2.status}`);
    let socketRejected = false;
    try {
      await verifyHsdAccessToken(bToken);
    } catch {
      socketRejected = true;
    }
    check('R.socket-auth-rejected', socketRejected, 'verifyHsdAccessToken (socket gateway) threw');
  } finally {
    const hhdFromIdentifiers = await HHDUser.find({
      $or: [{ mobile: { $in: created.identifiers } }, { email: { $in: created.identifiers } }],
    }).select('_id');
    const hhdIds = [...new Set([...created.hhds.filter(Boolean), ...hhdFromIdentifiers.map((h) => String(h._id))])];
    await HHDOrder.deleteMany({ orderId: { $regex: `^${TAG}-` } });
    await HHDRefreshToken.deleteMany({ userId: { $in: hhdIds.map((id) => new mongoose.Types.ObjectId(id)) } });
    await HHDOTP.deleteMany({ identifier: { $in: created.identifiers.map((i) => i.toLowerCase()) } });
    await HHDUser.deleteMany({ _id: { $in: hhdIds } });
    await PickerUser.deleteMany({ _id: { $in: created.pickers } });
    await mongoose.disconnect();
  }

  const failed = results.filter((r) => !r.pass);
  for (const r of results) {
    // eslint-disable-next-line no-console
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id.padEnd(34)} ${r.detail}`);
  }
  // eslint-disable-next-line no-console
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
