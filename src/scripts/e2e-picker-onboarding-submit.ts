/**
 * Picker App "Submit for review" E2E against live Mongo through the real Express
 * app: complete picker (face verified first, as the wizard does) → submit →
 * PENDING/under-review status; face / KYC / profile / work gaps → specific
 * section; ACTIVE with and without bank; rider accounts keep the rider checklist.
 *
 * Run: npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/e2e-picker-onboarding-submit.ts
 */
import '../config/env';
import dns from 'dns';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectDB } from '../database/mongoose';
import { createApp } from '../app';
import { PickerUser, PickerDocument, PickerBankAccount } from '../modules/picker/picker.models';
import { PickerOnboardingApplication } from '../modules/picker/picker.rider.models';
import { PICKER_JWT_SECRET, PICKER_TOKEN_AUDIENCE, buildAuthUserDto } from '../modules/picker/picker.auth.service';
import * as appService from '../modules/picker/picker.app.service';
import * as pickerOps from '../modules/admin/admin-picker-ops.controller';

type Ctrl = (req: any, res: any, next: (e?: any) => void) => Promise<void>;
/** Invoke an admin controller directly (bypasses admin auth, exercises the real handler + guards). */
function callCtrl(fn: Ctrl, req: Record<string, unknown>): Promise<{ status: number; body: any; error?: any }> {
  return new Promise((resolve) => {
    const res: any = {
      statusCode: 200,
      status(c: number) { this.statusCode = c; return this; },
      json(b: unknown) { resolve({ status: this.statusCode, body: b }); },
    };
    void fn({ headers: {}, ...req }, res, (e?: any) => resolve({ status: e?.statusCode || 500, body: null, error: e }));
  });
}

dns.setServers(['8.8.8.8', '1.1.1.1']);

const TAG = `pob${Date.now().toString().slice(-7)}`;
const BASE = '/api/v1/picker';
const HUB = 'DS-Adyar-01';

type Result = { id: string; pass: boolean; detail: string };
const results: Result[] = [];
const check = (id: string, cond: unknown, detail: string) => results.push({ id, pass: Boolean(cond), detail });
const created: string[] = [];

async function freePhone(): Promise<string> {
  for (;;) {
    const p = `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    if (!(await PickerUser.exists({ phone: p }))) return p;
  }
}

interface Setup {
  status?: string;
  role?: 'picker' | 'rider';
  profile?: boolean;
  hub?: boolean;
  docs?: 'ok' | 'none' | 'rejected';
  face?: 'none' | 'pending' | 'rejected';
  bank?: boolean;
}

async function makePicker(s: Setup = {}) {
  const sid = crypto.randomUUID();
  const user = await PickerUser.create({
    phone: await freePhone(),
    email: `${TAG}.${created.length}@e2e.local`,
    status: s.status || 'PENDING',
    workforceRole: s.role || 'picker',
    sessionToken: sid,
    ...(s.profile === false ? {} : { name: `E2E Onboard ${TAG}`, dob: new Date('1995-05-05') }),
    ...(s.hub === false ? {} : { currentLocationId: HUB }),
    ...(s.face === 'none' ? {} : { faceImageUrl: 'https://example.invalid/face.jpg', faceVerificationStatus: s.face === 'rejected' ? 'rejected' : 'pending' }),
    onboarding: { currentStep: 7, completedSteps: [1, 2, 3, 6], submittedForReviewAt: null },
  });
  const id = String(user._id);
  created.push(id);
  if ((s.docs || 'ok') !== 'none') {
    await PickerDocument.create([
      { userId: user._id, type: 'aadhar', documentNumber: '234567890123', url: 'https://example.invalid/a.jpg', status: s.docs === 'rejected' ? 'rejected' : 'pending', rejectionReason: s.docs === 'rejected' ? 'Image is blurry' : undefined },
      { userId: user._id, type: 'pan', documentNumber: 'ABCDE1234F', url: 'https://example.invalid/p.jpg', status: 'pending' },
    ]);
  }
  if (s.bank) {
    await PickerBankAccount.create({ userId: user._id, accountHolderName: 'E2E', accountNumber: '123456789012', ifscCode: 'HDFC0001234' });
  }
  const token = jwt.sign({ sub: id, userId: id, sid }, PICKER_JWT_SECRET, { expiresIn: '1h', audience: PICKER_TOKEN_AUDIENCE });
  return { id, token };
}

async function main(): Promise<void> {
  await connectDB();
  const api = request(createApp());
  const as = (token: string, client = 'picker') => ({ Authorization: `Bearer ${token}`, 'X-Selorg-Client': client });
  const submit = (token: string, client = 'picker') => api.post(`${BASE}/onboarding/submit`).set(as(token, client)).send({});
  const state = (token: string) => api.get(`${BASE}/onboarding/state`).set(as(token));
  const err = (res: request.Response) => res.body?.error || {};

  try {
    // ── A. Profile + Work + KYC + Face complete, Bank missing ──
    const PA = await makePicker({ face: 'none' });
    const faceA = await api.post(`${BASE}/verify/face`).set(as(PA.token)).send({ imageUrl: 'https://example.invalid/face.jpg', source: 'onboarding' });
    const faceUser = await PickerUser.findById(PA.id).lean() as any;
    check('A1.face-capture-is-not-a-submission', faceA.status === 200 && !faceUser?.onboarding?.submittedForReviewAt && !faceA.body.data?.submittedForReviewAt,
      `status=${faceA.status} storedSubmitted=${faceUser?.onboarding?.submittedForReviewAt}`);
    const subA = await submit(PA.token);
    const dA = err(subA).details?.[0];
    check('A2.submit-rejected-bank-missing', subA.status === 400 && err(subA).appCode === 'ONBOARDING_INCOMPLETE' && dA?.step === 'bank' && dA?.wizardStep === 8
      && err(subA).message === 'Add your bank account details.',
    `status=${subA.status} details=${JSON.stringify(err(subA).details)}`);
    const stA = (await state(PA.token)).body.data;
    check('A3.state-routes-to-bank-step', stA?.state === 'ONBOARDING' && stA?.step === 8 && stA?.onboardingComplete === false && !stA?.submittedForReviewAt
      && stA?.canEnterApp === false && stA?.missingSteps?.[0]?.step === 'bank',
    `state=${stA?.state} step=${stA?.step} complete=${stA?.onboardingComplete} submitted=${stA?.submittedForReviewAt}`);
    const apA = await callCtrl(pickerOps.approvePickerApplication, { params: { id: PA.id }, body: {} });
    const psA = await callCtrl(pickerOps.updatePickerStatus, { params: { id: PA.id }, body: { status: 'ACTIVE' } });
    const afterA = await PickerUser.findById(PA.id).select('status approvedAt').lean() as any;
    check('A4.admin-cannot-approve-or-activate', apA.status === 409 && apA.error?.code === 'ONBOARDING_INCOMPLETE' && psA.status === 409
      && afterA?.status === 'PENDING' && !afterA?.approvedAt,
    `approve=${apA.status}/${apA.error?.code} statusPatch=${psA.status} now=${afterA?.status}`);
    const prevAuto = process.env.PICKER_AUTO_APPROVE_AFTER_MS;
    process.env.PICKER_AUTO_APPROVE_AFTER_MS = '0';
    await PickerUser.updateOne({ _id: PA.id }, { $set: { 'onboarding.submittedForReviewAt': new Date(Date.now() - 60_000) } });
    await PickerOnboardingApplication.create({ applicationId: `E2E-${TAG}`, pickerId: new mongoose.Types.ObjectId(PA.id), status: 'under_review', submittedAt: new Date(Date.now() - 60_000) });
    const autoA = await appService.autoApproveSubmittedPicker(PA.id);
    if (prevAuto === undefined) delete process.env.PICKER_AUTO_APPROVE_AFTER_MS; else process.env.PICKER_AUTO_APPROVE_AFTER_MS = prevAuto;
    await PickerOnboardingApplication.deleteOne({ pickerId: PA.id });
    const legacyA = (await state(PA.token)).body.data;
    check('A5.auto-approve-refuses-incomplete', autoA === false && (await PickerUser.findById(PA.id).select('status').lean() as any)?.status === 'PENDING',
      `autoApproved=${autoA}`);
    check('A6.stale-submit-timestamp-not-under-review', !legacyA?.submittedForReviewAt && legacyA?.step === 8, `submitted=${legacyA?.submittedForReviewAt} step=${legacyA?.step}`);
    const authA = await buildAuthUserDto(await PickerUser.findById(PA.id).lean());
    check('A7.login-nextScreen-onboarding', authA.nextScreen === 'onboarding', `nextScreen=${authA.nextScreen}`);

    // ── E. Existing incomplete users resume at the first missing step ──
    const eKyc = (await state((await makePicker({ docs: 'none', bank: true })).token)).body.data;
    const eProfile = (await state((await makePicker({ profile: false, bank: true })).token)).body.data;
    check('E1.incomplete-users-resume-at-missing-step', eKyc?.step === 6 && eProfile?.step === 1 && !eKyc?.submittedForReviewAt,
      `kycStep=${eKyc?.step} profileStep=${eProfile?.step}`);

    // ── B/C. All complete → submit → pending (no auto-approve) → admin approves → Home ──
    const P1 = await makePicker({ face: 'none', bank: true });
    const face = await api.post(`${BASE}/verify/face`).set(as(P1.token)).send({ imageUrl: 'https://example.invalid/face.jpg', source: 'onboarding' });
    check('01.face-verify-ok', face.status === 200, `status=${face.status} code=${err(face).appCode}`);
    const ok = await submit(P1.token);
    const app1 = await PickerOnboardingApplication.findOne({ pickerId: P1.id }).lean() as any;
    check('02.submit-succeeds', ok.status === 201 && ok.body.data?.state === 'ONBOARDING' && !!ok.body.data?.submittedForReviewAt && app1?.status === 'under_review' && app1?.hubKey === HUB,
      `status=${ok.status} code=${err(ok).appCode} msg=${err(ok).message} state=${ok.body.data?.state} app=${app1?.status}`);
    const again = await submit(P1.token);
    check('03.resubmit-already-submitted', again.status === 409 && err(again).appCode === 'ALREADY_SUBMITTED', `status=${again.status} code=${err(again).appCode}`);
    const pending = (await state(P1.token)).body.data;
    check('04.pending-shows-under-review', pending?.state === 'ONBOARDING' && pending?.status === 'under_review' && !!pending?.submittedForReviewAt && pending?.accountStatus === 'PENDING',
      `state=${pending?.state} status=${pending?.status} account=${pending?.accountStatus}`);
    const authB = await buildAuthUserDto(await PickerUser.findById(P1.id).lean());
    check('B1.pending-cannot-enter-home', pending?.canEnterApp === false && pending?.onboardingComplete === true && authB.nextScreen === 'pending_review'
      && (await PickerUser.findById(P1.id).select('status').lean() as any)?.status === 'PENDING',
    `canEnterApp=${pending?.canEnterApp} nextScreen=${authB.nextScreen}`);
    const apC = await callCtrl(pickerOps.approvePickerApplication, { params: { id: P1.id }, body: {} });
    const stC = (await state(P1.token)).body.data;
    const authC = await buildAuthUserDto(await PickerUser.findById(P1.id).lean());
    check('C1.admin-approves-complete-picker', apC.status === 200 && stC?.state === 'ACTIVE',
      `approve=${apC.status}/${apC.error?.message} state=${stC?.state}`);
    check('C2.approved-goes-straight-to-home', stC?.nextAction === 'enter_app' && stC?.canEnterApp === true && stC?.deviceCollected === false && authC.nextScreen === 'main',
      `next=${stC?.nextAction} device=${stC?.deviceCollected} nextScreen=${authC.nextScreen}`);

    // ── D. Approved account without bank → bank step; saving bank unlocks Home ──
    const PD = await makePicker({ status: 'ACTIVE' });
    await PickerUser.updateOne({ _id: PD.id }, { $set: { approvedAt: new Date() } });
    const stD = (await state(PD.token)).body.data;
    const authD = await buildAuthUserDto(await PickerUser.findById(PD.id).lean());
    check('D1.bank-missing-after-login-goes-to-bank', stD?.nextAction === 'bank_details' && stD?.step === 8 && stD?.canEnterApp === false && authD.nextScreen === 'onboarding',
      `next=${stD?.nextAction} step=${stD?.step} nextScreen=${authD.nextScreen}`);
    const bankD = await api.post(`${BASE}/bank/accounts`).set(as(PD.token)).send({ holder: 'E2E D', acc: '123456789012', ifsc: 'HDFC0001234' });
    const stD2 = (await state(PD.token)).body.data;
    check('D2.saving-bank-unlocks-home', [200, 201].includes(bankD.status) && stD2?.nextAction === 'enter_app' && stD2?.bankDetailsComplete === true,
      `bank=${bankD.status} next=${stD2?.nextAction}`);

    // ── F. Existing approved users with bank + device continue to Home ──
    const PF = await makePicker({ status: 'ACTIVE', bank: true });
    await PickerUser.updateOne({ _id: PF.id }, { $set: { approvedAt: new Date() } });
    const stF = (await state(PF.token)).body.data;
    const authF = await buildAuthUserDto(await PickerUser.findById(PF.id).lean());
    check('F1.existing-approved-users-enter-home', stF?.nextAction === 'enter_app' && authF.nextScreen === 'main', `next=${stF?.nextAction} nextScreen=${authF.nextScreen}`);

    // ── 5–8. Gaps route to the right wizard section with a specific reason ──
    const noFace = await submit((await makePicker({ face: 'none', bank: true })).token);
    const d5 = err(noFace).details?.[0];
    check('05.face-incomplete-stays-on-kyc', noFace.status === 400 && err(noFace).appCode === 'ONBOARDING_INCOMPLETE' && d5?.step === 'face' && d5?.wizardStep === 7
      && err(noFace).message === 'Complete face verification.',
    `status=${noFace.status} details=${JSON.stringify(err(noFace).details)}`);
    const badFace = await submit((await makePicker({ face: 'rejected', bank: true })).token);
    check('06.face-rejected-recapture', err(badFace).details?.[0]?.step === 'face' && /capture your face again/.test(err(badFace).message),
      `details=${JSON.stringify(err(badFace).details)}`);
    const noDocs = await submit((await makePicker({ docs: 'none' })).token);
    const rejDocs = await submit((await makePicker({ docs: 'rejected' })).token);
    check('07.kyc-incomplete', err(noDocs).details?.[0]?.step === 'kyc' && err(noDocs).details?.[0]?.wizardStep === 6
      && err(rejDocs).message === 'Aadhaar was rejected: Image is blurry',
    `none=${JSON.stringify(err(noDocs).details)} rejected=${err(rejDocs).message}`);
    const noProfile = await submit((await makePicker({ profile: false })).token);
    const noHub = await submit((await makePicker({ hub: false })).token);
    check('08.profile-and-work-incomplete', err(noProfile).details?.[0]?.step === 'profile' && err(noHub).details?.[0]?.step === 'work' && err(noHub).details?.[0]?.wizardStep === 3,
      `profile=${JSON.stringify(err(noProfile).details)} work=${JSON.stringify(err(noHub).details)}`);
    check('09.no-generic-message', ![noFace, badFace, noDocs, rejDocs, noProfile, noHub].some((r) => err(r).message === 'Some onboarding steps are still incomplete.'),
      'messages are section-specific');

    // ── 10–11. ACTIVE users are not sent back into onboarding ──
    const A1 = await makePicker({ status: 'ACTIVE' });
    const aSubmit = await submit(A1.token);
    const aState = (await state(A1.token)).body.data;
    check('10.active-no-bank-goes-to-bank', aSubmit.status === 409 && err(aSubmit).appCode === 'ALREADY_APPROVED' && aState?.state === 'ACTIVE' && aState?.nextAction === 'bank_details',
      `submit=${aSubmit.status}/${err(aSubmit).appCode} state=${aState?.state} next=${aState?.nextAction}`);
    const A2 = await makePicker({ status: 'ACTIVE', bank: true });
    const a2State = (await state(A2.token)).body.data;
    check('11.active-with-bank-skips-bank', a2State?.state === 'ACTIVE' && a2State?.nextAction === 'enter_app' && a2State?.bankDetailsComplete === true,
      `state=${a2State?.state} next=${a2State?.nextAction}`);

    // ── 12. Rider accounts keep the rider checklist ──
    const R = await makePicker({ role: 'rider' });
    const rSubmit = await submit(R.token, 'rider');
    check('12.rider-path-unchanged', rSubmit.status === 400 && err(rSubmit).appCode === 'ONBOARDING_INCOMPLETE'
      && (err(rSubmit).details || []).some((d: any) => d.step === 'vehicle'),
    `status=${rSubmit.status} steps=${(err(rSubmit).details || []).map((d: any) => d.step).join(',')}`);
    const RA = await makePicker({ role: 'rider', status: 'ACTIVE' });
    const authR = await buildAuthUserDto(await PickerUser.findById(RA.id).lean());
    check('13.rider-login-unchanged', authR.nextScreen === 'main', `nextScreen=${authR.nextScreen}`);
  } catch (e) {
    check('run.aborted', false, e instanceof Error ? `${e.message}\n${e.stack}` : String(e));
  } finally {
    const ids = created.map((id) => new mongoose.Types.ObjectId(id));
    await Promise.all([
      PickerDocument.deleteMany({ userId: { $in: ids } }),
      PickerBankAccount.deleteMany({ userId: { $in: ids } }),
      PickerOnboardingApplication.deleteMany({ pickerId: { $in: ids } }),
      PickerUser.deleteMany({ _id: { $in: ids } }),
    ]).catch((e) => console.error('cleanup failed', e));
  }

  const failed = results.filter((r) => !r.pass);
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id}  ${r.detail}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await mongoose.disconnect();
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
