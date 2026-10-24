/**
 * Monthly workforce payroll (pickers and riders), computed on the backend from
 * persistent data: attendance, approved leave, deliveries and the active
 * Earning Rules. Nothing here is hardcoded per worker — salary, overtime and
 * incentive / deduction amounts come from `admin_earning_rules`.
 *
 * Lifecycle of a month's pay:
 *   earned    — live total from attendance, OT, deliveries, rules and adjustments
 *   approved  — amount an approver locked for the month (re-approve if earned changes)
 *   credited  — amount already in the worker's wallet (payroll credits; for riders
 *               also the per-delivery payouts credited at delivery time)
 *   payable   — approved − credited (what a "Credit" action will put in the wallet)
 *
 * Base salary rules:
 *   - Fixed salary S is earned over a standard working-day basis W (default 26,
 *     i.e. the month's remaining days are weekly offs and are paid inside S).
 *   - Day rate = S / W. Earned days = full days + ½ × half days + approved leave
 *     days, capped at W. Base earned = day rate × earned days.
 *   - Unpaid days (eligible-to-date − earned) are shown as the attendance deduction.
 *   - Overtime is separate from base: paid per the active Overtime rule.
 */
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { EarningRule } from '../admin/admin-workforce.models';
import { PickerAttendance, PickerUser } from '../picker/picker.models';
import { LeaveRequest } from '../warehouse/warehouse.models';
import { Order } from '../orders/order.model';
import { creditEarnings } from '../picker/picker.service';
import { ensurePickerPayRules } from '../picker/picker.pay';
import { pickerConfig } from '../picker/picker.config';
import { WorkforcePayroll, type IWorkforcePayroll, type PayrollWorkforce } from './workforce-payroll.model';

const IST_MS = 330 * 60 * 1000;
const DAY_MS = 86_400_000;

// ─── Month helpers (IST) ─────────────────────────────────────────────────────

export function currentMonthKey(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + IST_MS);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function parseMonth(month?: string | null): string {
  const m = String(month || '').trim();
  if (!m) return currentMonthKey();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw AppError.badRequest('month must be YYYY-MM');
  return m;
}

export function monthBounds(month: string): { start: Date; end: Date; daysInMonth: number } {
  const [y, m] = month.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1) - IST_MS);
  const end = new Date(Date.UTC(y, m, 1) - IST_MS);
  return { start, end, daysInMonth: Math.round((end.getTime() - start.getTime()) / DAY_MS) };
}

function istDateKey(d: Date): string {
  const ist = new Date(d.getTime() + IST_MS);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${String(ist.getUTCDate()).padStart(2, '0')}`;
}

function istMinuteOfDay(d: Date): number {
  const ist = new Date(d.getTime() + IST_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

/** Days of the month that have started, in IST (0 for a future month, all for a past one). */
function elapsedDays(month: string, now: Date): number {
  const { start, end, daysInMonth } = monthBounds(month);
  if (now.getTime() >= end.getTime()) return daysInMonth;
  if (now.getTime() < start.getTime()) return 0;
  return Math.floor((now.getTime() - start.getTime()) / DAY_MS) + 1;
}

// ─── Policy from Earning Rules ───────────────────────────────────────────────

function rupees(amount?: string | null): number | null {
  const match = String(amount || '').replace(/,/g, '').match(/₹\s*([\d.]+)/);
  if (!match) return null;
  const v = Number(match[1]);
  return Number.isFinite(v) ? v : null;
}

function multiplier(amount?: string | null): number | null {
  const match = String(amount || '').match(/([\d.]+)\s*x/i);
  if (!match) return null;
  const v = Number(match[1]);
  return Number.isFinite(v) ? v : null;
}

function perHour(amount?: string | null): number | null {
  return /per\s*hour|\/\s*hr|\/\s*h\b/i.test(String(amount || '')) ? rupees(amount) : null;
}

/** "18:00–21:00" (any dash) → minutes-of-day window. */
function timeWindow(condition?: string | null): { from: number; to: number } | null {
  const m = String(condition || '').match(/(\d{1,2}):(\d{2})\s*[–—-]\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return { from: Number(m[1]) * 60 + Number(m[2]), to: Number(m[3]) * 60 + Number(m[4]) };
}

function graceMinutes(condition?: string | null): number {
  const m = String(condition || '').match(/(\d+)\s*min/i);
  return m ? Number(m[1]) : 0;
}

export interface PayrollPolicy {
  workforce: PayrollWorkforce;
  salary: number;
  salaryRule: string | null;
  standardDays: number;
  otMultiplier: number | null;
  otPerHour: number | null;
  otRule: string | null;
  peak: { amount: number; window: { from: number; to: number }; rule: string } | null;
  latePenalty: { amount: number; graceMinutes: number; rule: string } | null;
}

function standardDaysFor(workforce: PayrollWorkforce): number {
  const raw = Number(workforce === 'rider' ? process.env.RIDER_STANDARD_WORKING_DAYS : process.env.PICKER_STANDARD_WORKING_DAYS);
  const fallback = Number(process.env.PAYROLL_STANDARD_WORKING_DAYS);
  const n = Number.isFinite(raw) && raw > 0 ? raw : Number.isFinite(fallback) && fallback > 0 ? fallback : 26;
  return Math.min(31, Math.max(1, Math.round(n)));
}

export async function loadPayrollPolicy(workforce: PayrollWorkforce): Promise<PayrollPolicy> {
  if (workforce === 'picker') await ensurePickerPayRules();
  const rules = await EarningRule.find({ appliesTo: workforce === 'rider' ? 'Rider' : 'Picker', statusLabel: 'Active' })
    .sort({ createdAt: -1 })
    .lean();
  const salaryRule = rules.find((r) => r.component === 'Fixed salary');
  const otRule = rules.find((r) => r.component === 'Overtime');
  const peakRule = rules.find((r) => r.component === 'Peak incentive');
  const lateRule = rules.find((r) => r.component === 'Deduction' && /late|promise/i.test(`${r.name} ${r.condition}`));

  const salary = salaryRule ? rupees(salaryRule.amount) ?? 0 : 0;
  const otPerHourValue = otRule ? perHour(otRule.amount) : null;
  const otMult = otRule ? multiplier(otRule.amount) ?? (workforce === 'picker' ? pickerConfig.overtimeMultiplier : null) : null;
  const peakAmount = peakRule ? rupees(peakRule.amount) : null;
  const peakWindow = peakRule ? timeWindow(peakRule.condition) : null;
  const lateAmount = lateRule ? rupees(lateRule.amount) : null;

  return {
    workforce,
    salary,
    salaryRule: salaryRule?.name ?? null,
    standardDays: standardDaysFor(workforce),
    otMultiplier: otPerHourValue != null ? null : otMult,
    otPerHour: otPerHourValue,
    otRule: otRule?.name ?? null,
    peak: peakAmount != null && peakWindow ? { amount: peakAmount, window: peakWindow, rule: peakRule!.name } : null,
    latePenalty: lateAmount != null ? { amount: lateAmount, graceMinutes: graceMinutes(lateRule!.condition), rule: lateRule!.name } : null,
  };
}

function otPay(policy: PayrollPolicy, minutes: number): number {
  const hours = Math.max(0, minutes) / 60;
  if (!hours) return 0;
  if (policy.otPerHour != null) return Math.round(hours * policy.otPerHour);
  if (policy.otMultiplier == null || !policy.salary) return 0;
  const shiftHours = pickerConfig.defaultShiftMinutes / 60;
  const hourly = policy.salary / (policy.standardDays * shiftHours);
  return Math.round(hours * hourly * policy.otMultiplier);
}

// ─── Computation ─────────────────────────────────────────────────────────────

export interface PayrollBreakdown {
  userId: string;
  name: string;
  phone: string | null;
  store: string | null;
  workforce: PayrollWorkforce;
  month: string;
  monthClosed: boolean;
  salary: number;
  standardDays: number;
  weeklyOffs: number;
  eligibleDays: number;
  presentDays: number;
  halfDays: number;
  absentDays: number;
  leaveDays: number;
  earnedDays: number;
  unpaidDays: number;
  dayRate: number;
  baseEarned: number;
  attendanceDeduction: number;
  otMinutes: number;
  otHours: number;
  otEarned: number;
  deliveries: number;
  deliveryEarnings: number;
  incentives: number;
  ruleDeductions: number;
  adjustments: Array<{ label: string; amount: number; byName?: string | null; at: string }>;
  adjustmentsTotal: number;
  deductions: number;
  earned: number;
  approved: number;
  credited: number;
  payable: number;
  status: 'draft' | 'approved' | 'credited';
  needsReapproval: boolean;
  approvedAt: string | null;
  approvedByName: string | null;
  creditedAt: string | null;
  rules: { salary: string | null; overtime: string | null; incentive: string | null; deduction: string | null };
}

export type Worker = {
  _id: mongoose.Types.ObjectId;
  name?: string;
  phone?: string;
  phoneIsPlaceholder?: boolean;
  currentLocationId?: string;
  employment?: { employeeId?: string };
};

const CLASS_RANK: Record<string, number> = { absent: 1, 'half-day': 2, present: 3 };

export async function computeForWorkers(
  workers: Worker[],
  workforce: PayrollWorkforce,
  month: string,
  now: Date = new Date(),
): Promise<PayrollBreakdown[]> {
  if (!workers.length) return [];
  const policy = await loadPayrollPolicy(workforce);
  const { start, end, daysInMonth } = monthBounds(month);
  const ids = workers.map((w) => w._id);
  const idStrings = workers.map((w) => String(w._id));
  const staffKeys = [
    ...idStrings,
    ...workers.map((w) => w.employment?.employeeId).filter((v): v is string => Boolean(v)),
  ];

  const [attendance, leaves, records, delivered] = await Promise.all([
    PickerAttendance.find({
      userId: { $in: ids },
      $or: [{ businessDate: { $regex: `^${month}-` } }, { businessDate: null, punchIn: { $gte: start, $lt: end } }],
    })
      .select('userId status overtimeMinutes businessDate punchIn punchOut')
      .lean() as Promise<Array<{ userId: mongoose.Types.ObjectId; status?: string; overtimeMinutes?: number; businessDate?: string | null; punchIn: Date; punchOut?: Date | null }>>,
    LeaveRequest.find({ staffId: { $in: staffKeys }, status: 'approved', startDate: { $lt: end }, endDate: { $gte: start } })
      .select('staffId startDate endDate')
      .lean() as Promise<Array<{ staffId: string; startDate: Date; endDate: Date }>>,
    WorkforcePayroll.find({ userId: { $in: ids }, month }).lean() as Promise<IWorkforcePayroll[]>,
    workforce === 'rider'
      ? (Order.find({ pickerId: { $in: ids }, status: 'delivered', deliveredAt: { $gte: start, $lt: end } })
          .select('pickerId riderPayout deliveredAt acceptedAt etaMinutes deliveryProof.status')
          .lean() as Promise<Array<{ pickerId: mongoose.Types.ObjectId; riderPayout?: number; deliveredAt?: Date; acceptedAt?: Date | null; etaMinutes?: number; deliveryProof?: { status?: string } | null }>>)
      : Promise.resolve([] as Array<{ pickerId: mongoose.Types.ObjectId; riderPayout?: number; deliveredAt?: Date; acceptedAt?: Date | null; etaMinutes?: number; deliveryProof?: { status?: string } | null }>),
  ]);

  // Best attendance class per business day; OT summed over all sessions.
  const dayClass = new Map<string, Map<string, string>>();
  const otByUser = new Map<string, number>();
  for (const rec of attendance) {
    const uid = String(rec.userId);
    otByUser.set(uid, (otByUser.get(uid) ?? 0) + (rec.overtimeMinutes || 0));
    if (!rec.punchOut || !rec.status || !(rec.status in CLASS_RANK)) continue; // open sessions count once closed
    const day = rec.businessDate || istDateKey(new Date(rec.punchIn));
    const days = dayClass.get(uid) ?? new Map<string, string>();
    const prev = days.get(day);
    if (!prev || CLASS_RANK[rec.status] > CLASS_RANK[prev]) days.set(day, rec.status);
    dayClass.set(uid, days);
  }

  const staffToUser = new Map<string, string>();
  for (const w of workers) {
    staffToUser.set(String(w._id), String(w._id));
    if (w.employment?.employeeId) staffToUser.set(w.employment.employeeId, String(w._id));
  }
  const leaveByUser = new Map<string, Set<string>>();
  for (const lv of leaves) {
    const uid = staffToUser.get(String(lv.staffId));
    if (!uid) continue;
    const set = leaveByUser.get(uid) ?? new Set<string>();
    const from = Math.max(new Date(lv.startDate).getTime(), start.getTime());
    const to = Math.min(new Date(lv.endDate).getTime(), end.getTime() - 1);
    for (let t = from; t <= to; t += DAY_MS) set.add(istDateKey(new Date(t)));
    leaveByUser.set(uid, set);
  }

  const ordersByUser = new Map<string, typeof delivered>();
  for (const o of delivered) {
    // Held and rejected proofs are not pay until a supervisor confirms them.
    const proof = o.deliveryProof?.status;
    if (proof === 'pending_review' || proof === 'rejected') continue;
    const uid = String(o.pickerId);
    const list = ordersByUser.get(uid) ?? [];
    list.push(o);
    ordersByUser.set(uid, list);
  }
  const recordByUser = new Map(records.map((r) => [String(r.userId), r]));

  const monthClosed = now.getTime() >= end.getTime();
  const elapsed = elapsedDays(month, now);
  const W = policy.standardDays;
  const eligibleDays = monthClosed ? W : Math.round((W * elapsed) / daysInMonth);
  const dayRate = W > 0 ? policy.salary / W : 0;

  return workers.map((w) => {
    const uid = String(w._id);
    const days = dayClass.get(uid) ?? new Map<string, string>();
    const leaveDays = [...(leaveByUser.get(uid) ?? [])].filter((d) => !days.has(d) || days.get(d) === 'absent').length;
    let presentDays = 0;
    let halfDays = 0;
    let absentDays = 0;
    for (const cls of days.values()) {
      if (cls === 'present') presentDays += 1;
      else if (cls === 'half-day') halfDays += 1;
      else absentDays += 1;
    }
    const earnedDays = Math.min(W, presentDays + halfDays * 0.5 + leaveDays);
    const unpaidDays = Math.max(0, eligibleDays - earnedDays);
    const baseEarned = Math.round(dayRate * earnedDays);
    const attendanceDeduction = Math.round(dayRate * unpaidDays);

    const otMinutes = otByUser.get(uid) ?? 0;
    const otEarned = otPay(policy, otMinutes);

    const orders = ordersByUser.get(uid) ?? [];
    const deliveryEarnings = Math.round(orders.reduce((s, o) => s + (o.riderPayout || 0), 0));
    let incentives = 0;
    let ruleDeductions = 0;
    if (policy.peak) {
      const { from, to } = policy.peak.window;
      const inWindow = (m: number) => (from <= to ? m >= from && m < to : m >= from || m < to);
      incentives = orders.filter((o) => o.deliveredAt && inWindow(istMinuteOfDay(new Date(o.deliveredAt)))).length * policy.peak.amount;
    }
    if (policy.latePenalty) {
      const late = orders.filter((o) => {
        if (!o.deliveredAt || !o.acceptedAt || !(Number(o.etaMinutes) > 0)) return false;
        const allowedMs = (Number(o.etaMinutes) + policy.latePenalty!.graceMinutes) * 60_000;
        return new Date(o.deliveredAt).getTime() - new Date(o.acceptedAt).getTime() > allowedMs;
      }).length;
      ruleDeductions = late * policy.latePenalty.amount;
    }

    const record = recordByUser.get(uid);
    const adjustments = (record?.adjustments ?? []).map((a) => ({
      label: a.label,
      amount: a.amount,
      byName: a.byName ?? null,
      at: new Date(a.at).toISOString(),
    }));
    const adjustmentsTotal = adjustments.reduce((s, a) => s + a.amount, 0);
    const negativeAdjustments = adjustments.filter((a) => a.amount < 0).reduce((s, a) => s - a.amount, 0);

    const earned = Math.max(0, Math.round(baseEarned + otEarned + deliveryEarnings + incentives - ruleDeductions + adjustmentsTotal));
    const approved = record && record.status !== 'draft' ? Math.round(record.approvedAmount ?? 0) : 0;
    // Riders' delivery payouts are credited to the wallet at delivery time.
    const credited = Math.round((record?.creditedAmount ?? 0) + deliveryEarnings);
    const payable = Math.max(0, approved - credited);
    const status: PayrollBreakdown['status'] = !record || record.status === 'draft' ? 'draft' : payable === 0 && credited >= approved ? 'credited' : 'approved';

    return {
      userId: uid,
      name: (w.name || '').trim() || (!w.phoneIsPlaceholder && w.phone ? w.phone : `${workforce === 'rider' ? 'Rider' : 'Picker'} ···${uid.slice(-4).toUpperCase()}`),
      phone: !w.phoneIsPlaceholder && w.phone ? w.phone : null,
      store: w.currentLocationId || null,
      workforce,
      month,
      monthClosed,
      salary: policy.salary,
      standardDays: W,
      weeklyOffs: Math.max(0, daysInMonth - W),
      eligibleDays,
      presentDays,
      halfDays,
      absentDays,
      leaveDays,
      earnedDays,
      unpaidDays,
      dayRate: Math.round(dayRate * 100) / 100,
      baseEarned,
      attendanceDeduction,
      otMinutes,
      otHours: Math.round((otMinutes / 60) * 10) / 10,
      otEarned,
      deliveries: orders.length,
      deliveryEarnings,
      incentives,
      ruleDeductions,
      adjustments,
      adjustmentsTotal,
      deductions: ruleDeductions + negativeAdjustments,
      earned,
      approved,
      credited,
      payable,
      status,
      needsReapproval: status !== 'draft' && approved !== earned,
      approvedAt: record?.approvedAt ? new Date(record.approvedAt).toISOString() : null,
      approvedByName: record?.approvedByName ?? null,
      creditedAt: record?.creditedAt ? new Date(record.creditedAt).toISOString() : null,
      rules: {
        salary: policy.salaryRule,
        overtime: policy.otRule,
        incentive: policy.peak?.rule ?? null,
        deduction: policy.latePenalty?.rule ?? null,
      },
    };
  });
}

function workerFilter(workforce: PayrollWorkforce): Record<string, unknown> {
  return workforce === 'rider' ? { workforceRole: 'rider' } : { workforceRole: { $ne: 'rider' } };
}

const WORKER_FIELDS = '_id name phone phoneIsPlaceholder currentLocationId employment';

export async function listPayroll(
  workforce: PayrollWorkforce,
  month: string,
  opts: { q?: string; limit?: number } = {},
): Promise<{ month: string; rows: PayrollBreakdown[]; totals: Record<string, number> }> {
  const filter: Record<string, unknown> = {
    ...workerFilter(workforce),
    status: { $in: ['ACTIVE', 'active', 'SUSPENDED'] },
  };
  if (opts.q?.trim()) {
    const re = new RegExp(opts.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: re }, { phone: re }];
  }
  const workers = (await PickerUser.find(filter)
    .select(WORKER_FIELDS)
    .sort({ name: 1 })
    .limit(Math.min(1000, Math.max(1, opts.limit ?? 500)))
    .lean()) as Worker[];
  const rows = await computeForWorkers(workers, workforce, month);
  const totals = rows.reduce(
    (t, r) => ({
      people: t.people + 1,
      earned: t.earned + r.earned,
      baseEarned: t.baseEarned + r.baseEarned,
      otEarned: t.otEarned + r.otEarned,
      deductions: t.deductions + r.deductions,
      approved: t.approved + r.approved,
      credited: t.credited + r.credited,
      payable: t.payable + r.payable,
      pendingApproval: t.pendingApproval + (r.status === 'draft' || r.needsReapproval ? 1 : 0),
    }),
    { people: 0, earned: 0, baseEarned: 0, otEarned: 0, deductions: 0, approved: 0, credited: 0, payable: 0, pendingApproval: 0 },
  );
  return { month, rows, totals };
}

async function loadWorker(workforce: PayrollWorkforce, userId: string): Promise<Worker> {
  if (!mongoose.isValidObjectId(userId)) throw AppError.badRequest('Invalid worker id');
  const worker = (await PickerUser.findOne({ _id: userId, ...workerFilter(workforce) }).select(WORKER_FIELDS).lean()) as Worker | null;
  if (!worker) throw AppError.notFound(workforce === 'rider' ? 'Rider' : 'Picker');
  return worker;
}

export async function getPayroll(workforce: PayrollWorkforce, userId: string, month: string): Promise<PayrollBreakdown> {
  const worker = await loadWorker(workforce, userId);
  const [row] = await computeForWorkers([worker], workforce, month);
  return row;
}

type Actor = { id?: string | null; name?: string | null };

async function upsertRecord(workforce: PayrollWorkforce, userId: string, month: string) {
  return WorkforcePayroll.findOneAndUpdate(
    { userId: new mongoose.Types.ObjectId(userId), month },
    { $setOnInsert: { workforce, status: 'draft', creditedAmount: 0 } },
    { upsert: true, new: true },
  );
}

export async function addAdjustment(
  workforce: PayrollWorkforce,
  userId: string,
  month: string,
  input: { label: string; amount: number },
  actor: Actor,
): Promise<PayrollBreakdown> {
  await loadWorker(workforce, userId);
  const label = String(input.label || '').trim();
  const amount = Math.round(Number(input.amount));
  if (!label) throw AppError.badRequest('A reason is required for an adjustment');
  if (!Number.isFinite(amount) || amount === 0) throw AppError.badRequest('Adjustment amount must be a non-zero number');
  if (Math.abs(amount) > 100000) throw AppError.badRequest('Adjustment must be within ₹1,00,000');
  const record = await upsertRecord(workforce, userId, month);
  if (record.status === 'credited') throw AppError.conflict('This month is fully credited; adjust the next month instead');
  record.adjustments.push({ label, amount, byName: actor.name ?? null, at: new Date() });
  await record.save();
  return getPayroll(workforce, userId, month);
}

/** Locks the current earned amount as approved (re-approval replaces it). */
export async function approvePayroll(
  workforce: PayrollWorkforce,
  userId: string,
  month: string,
  actor: Actor,
): Promise<PayrollBreakdown> {
  const before = await getPayroll(workforce, userId, month);
  const record = await upsertRecord(workforce, userId, month);
  if (before.earned < before.credited) {
    throw AppError.conflict('Earned amount is below what was already credited; add an adjustment first');
  }
  record.status = 'approved';
  record.approvedAmount = before.earned;
  record.approvedSnapshot = { ...before, adjustments: undefined } as unknown as Record<string, unknown>;
  record.approvedBy = actor.id ?? null;
  record.approvedByName = actor.name ?? null;
  record.approvedAt = new Date();
  await record.save();
  return getPayroll(workforce, userId, month);
}

/** Credits the payable (approved − credited) to the worker's wallet. */
export async function creditPayroll(
  workforce: PayrollWorkforce,
  userId: string,
  month: string,
  actor: Actor,
): Promise<PayrollBreakdown> {
  const current = await getPayroll(workforce, userId, month);
  if (current.status === 'draft') throw AppError.conflict('Approve the payroll before crediting it');
  if (current.needsReapproval) throw AppError.conflict('Earnings changed since approval; re-approve before crediting');
  if (current.payable <= 0) throw AppError.conflict('Nothing is payable for this month');

  const ref = `payroll:${month}:${Date.now()}`;
  // Reserve the credit first so a double click cannot pay twice.
  const reserved = await WorkforcePayroll.findOneAndUpdate(
    { userId: new mongoose.Types.ObjectId(userId), month, status: { $ne: 'draft' }, creditedAmount: current.credited - current.deliveryEarnings },
    { $inc: { creditedAmount: current.payable }, $set: { creditedAt: new Date() }, $push: { creditRefs: ref } },
    { new: true },
  );
  if (!reserved) throw AppError.conflict('Payroll changed while crediting; refresh and try again');
  await creditEarnings(
    userId,
    current.payable,
    `${workforce === 'rider' ? 'Rider' : 'Picker'} pay · ${month}${actor.name ? ` · approved by ${actor.name}` : ''}`,
    ref,
  );
  const after = await getPayroll(workforce, userId, month);
  if (after.payable === 0) await WorkforcePayroll.updateOne({ _id: reserved._id }, { $set: { status: 'credited' } });
  return getPayroll(workforce, userId, month);
}
