import { Types } from 'mongoose';
import { z } from 'zod';
import { AdminDirectoryUser } from '../admin/admin-directory.model';
import { ContainerStall } from '../stall-managers/stall.model';
import {
  StallArea,
  StallEarning,
  StallEmployee,
  StallIncentiveRule,
  nextCode,
  type IStallEarning,
  type IStallEmployee,
  type IStallIncentiveRule,
} from './stall-network.models';
import { AppError } from '../../utils/AppError';
import { assertFresh, audit, escape, notify, todayIst, type Actor } from './stall-network.service';
import { ruleEarnings } from './stall-programs.service';
import type {
  adjustEarningSchema,
  approveEarningSchema,
  calculateEarningsSchema,
  earningQuerySchema,
  holdEarningSchema,
  payEarningSchema,
} from './stall-network.validation';

type In<S extends z.ZodTypeAny> = z.output<S>;

const DAY = 86_400_000;
const currentPeriod = () => todayIst().slice(0, 7);
const daysInMonth = (period: string) => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).getUTCDate();
const lastDay = (period: string) => `${period}-${String(daysInMonth(period)).padStart(2, '0')}`;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

function earningView(e: IStallEarning) {
  return {
    id: String(e._id),
    code: e.code,
    period: e.period,
    employee: { id: String(e.employeeId), code: e.employeeCode, name: e.employeeName },
    areaName: e.areaName,
    stallCode: e.stallCode,
    workedDays: e.workedDays,
    periodDays: e.periodDays,
    monthlySalary: e.monthlySalary,
    fixedSalary: e.fixedSalary,
    incentives: e.incentives.map((l) => ({ ruleId: String(l.ruleId), ruleCode: l.ruleCode, ruleName: l.ruleName, metric: l.metric, units: l.units, amount: l.amount })),
    incentiveTotal: e.incentiveTotal,
    deduction: e.deduction,
    deductionNote: e.deductionNote,
    total: e.total,
    status: e.status,
    calculatedAt: e.calculatedAt,
    calculatedBy: e.calculatedBy?.name ?? '',
    approvedAt: e.approvedAt,
    approvedBy: e.approvedBy,
    holdReason: e.holdReason,
    paidOn: e.paidOn,
    paymentMethod: e.paymentMethod,
    paymentRef: e.paymentRef,
    paidBy: e.paidBy,
    updatedAt: e.updatedAt,
  };
}

export async function listEarnings(query: In<typeof earningQuerySchema>) {
  const periods: string[] = (await StallEarning.distinct('period')).sort().reverse();
  const period = query.period ?? periods[0] ?? currentPeriod();
  const scope: Record<string, unknown> = { period };
  if (query.areaId) scope.areaId = new Types.ObjectId(query.areaId);
  if (query.q) {
    const rx = new RegExp(escape(query.q), 'i');
    scope.$or = [{ code: rx }, { employeeName: rx }, { employeeCode: rx }, { stallCode: rx }];
  }
  const all = await StallEarning.find(scope).select('status total fixedSalary incentiveTotal').lean();
  const counts = { all: all.length, pending: 0, approved: 0, on_hold: 0, paid: 0 };
  for (const e of all) counts[e.status] += 1;
  const sum = (rows: typeof all, k: 'total' | 'fixedSalary' | 'incentiveTotal') => rows.reduce((s, e) => s + (e[k] ?? 0), 0);
  const unpaid = all.filter((e) => e.status !== 'paid');

  const filter = query.tab === 'all' ? scope : { ...scope, status: query.tab };
  const total = query.tab === 'all' ? counts.all : counts[query.tab];
  const rows = await StallEarning.find(filter)
    .sort({ [query.sort]: query.dir === 'asc' ? 1 : -1, _id: 1 })
    .skip((query.page - 1) * query.limit)
    .limit(query.limit)
    .lean<IStallEarning[]>();

  return {
    period,
    periods: periods.includes(currentPeriod()) ? periods : [currentPeriod(), ...periods],
    periodOpen: period >= currentPeriod(),
    rows: rows.map(earningView),
    total,
    page: query.page,
    limit: query.limit,
    tabCounts: counts,
    kpis: {
      payable: sum(all, 'total'),
      fixedSalary: sum(all, 'fixedSalary'),
      incentives: sum(all, 'incentiveTotal'),
      employees: all.length,
      onHold: counts.on_hold,
      avgIncentive: all.length ? Math.round(sum(all, 'incentiveTotal') / all.length) : 0,
      pendingPayout: sum(unpaid, 'total'),
      paidOut: sum(all.filter((e) => e.status === 'paid'), 'total'),
    },
  };
}

export async function exportEarnings(query: In<typeof earningQuerySchema>) {
  const period = query.period ?? currentPeriod();
  const filter: Record<string, unknown> = { period };
  if (query.tab !== 'all') filter.status = query.tab;
  if (query.areaId) filter.areaId = new Types.ObjectId(query.areaId);
  if (query.q) {
    const rx = new RegExp(escape(query.q), 'i');
    filter.$or = [{ code: rx }, { employeeName: rx }, { employeeCode: rx }, { stallCode: rx }];
  }
  const rows = await StallEarning.find(filter).sort({ [query.sort]: query.dir === 'asc' ? 1 : -1, _id: 1 }).limit(5000).lean<IStallEarning[]>();
  return { period, rows: rows.map(earningView) };
}

/** Builds (or rebuilds) every employee's payable for the month. Approved, held and paid rows stay frozen. */
export async function calculateEarnings(input: In<typeof calculateEarningsSchema>, by: Actor) {
  const { period } = input;
  if (period > currentPeriod()) throw AppError.badRequest('Earnings can’t be calculated for a future month');
  const from = `${period}-01`;
  const to = period === currentPeriod() ? todayIst() : lastDay(period);
  const periodDays = daysInMonth(period);

  const [employees, rules, areas, existing] = await Promise.all([
    StallEmployee.find({ joinedOn: { $lte: to }, status: { $ne: 'exited' } }).lean<IStallEmployee[]>(),
    StallIncentiveRule.find({ status: { $in: ['active', 'expired'] }, effectiveFrom: { $lte: to }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: from } }] }).lean<
      IStallIncentiveRule[]
    >(),
    StallArea.find().select('name').lean(),
    StallEarning.find({ period }).lean<IStallEarning[]>(),
  ]);
  const stalls = await ContainerStall.find({ _id: { $in: employees.map((e) => e.stallId).filter(Boolean) } }).select('code').lean();
  const stallCode = new Map(stalls.map((s) => [String(s._id), s.code]));
  const areaName = new Map(areas.map((a) => [String(a._id), a.name]));
  const byEmployee = new Map(existing.map((e) => [String(e.employeeId), e]));
  const perRule = await Promise.all(rules.map(async (r) => ({ rule: r, earned: await ruleEarnings(r, from, to) })));

  const result = { period, created: 0, recalculated: 0, locked: 0 };
  for (const emp of employees) {
    const key = String(emp._id);
    const prev = byEmployee.get(key);
    if (prev && prev.status !== 'pending') {
      result.locked += 1;
      continue;
    }
    const start = emp.joinedOn > from ? emp.joinedOn : from;
    const workedDays = Math.max(0, daysBetween(start, to));
    const fixedSalary = Math.round((emp.fixedSalary * workedDays) / periodDays);
    const incentives = perRule
      .map(({ rule, earned }) => ({ rule, got: earned.get(key) }))
      .filter((x) => x.got && x.got.payout > 0)
      .map(({ rule, got }) => ({ ruleId: rule._id as Types.ObjectId, ruleCode: rule.code, ruleName: rule.name, metric: rule.metric, units: got!.units, amount: got!.payout }));
    const incentiveTotal = incentives.reduce((s, l) => s + l.amount, 0);
    const deduction = prev?.deduction ?? 0;
    const fields = {
      employeeCode: emp.code,
      employeeName: emp.name,
      employeeEmail: emp.email ?? '',
      areaId: emp.areaId ?? null,
      areaName: areaName.get(String(emp.areaId)) ?? '',
      stallCode: emp.stallId ? stallCode.get(String(emp.stallId)) ?? '' : '',
      workedDays,
      periodDays,
      monthlySalary: emp.fixedSalary,
      fixedSalary,
      incentives,
      incentiveTotal,
      total: Math.max(0, fixedSalary + incentiveTotal - deduction),
      calculatedAt: new Date(),
      calculatedBy: { userId: by.userId ?? null, name: by.name },
    };
    if (prev) {
      await StallEarning.updateOne({ _id: prev._id, status: 'pending' }, { $set: fields });
      result.recalculated += 1;
    } else {
      await StallEarning.create({ code: await nextCode('earning'), period, employeeId: emp._id, ...fields });
      result.created += 1;
    }
  }
  await audit(by, 'earnings_calculate', 'StallEarning', period, { ...result, rules: rules.map((r) => r.code) });
  return result;
}

async function loadEarning(id: string) {
  const e = await StallEarning.findById(id);
  if (!e) throw AppError.notFound('Earning', id);
  return e;
}

function assertStatus(e: IStallEarning, allowed: IStallEarning['status'][], what: string) {
  if (!allowed.includes(e.status)) throw AppError.conflict(`${e.code} is ${e.status.replace('_', ' ')} — it can’t be ${what}`, 'BAD_STATUS');
}

export async function adjustEarning(id: string, input: In<typeof adjustEarningSchema>, by: Actor) {
  const e = await loadEarning(id);
  assertFresh(e, input.updatedAt);
  assertStatus(e, ['pending'], 'adjusted');
  const gross = e.fixedSalary + e.incentiveTotal;
  if (input.deduction > gross) throw AppError.badRequest(`Deduction can’t exceed the gross payable of ${rupees(gross)}`);
  if (input.deduction === e.deduction) throw AppError.badRequest('Nothing changed');
  const before = { deduction: e.deduction, total: e.total };
  e.set({ deduction: input.deduction, deductionNote: input.note, total: gross - input.deduction });
  await e.save();
  await audit(by, 'earning_adjust', 'StallEarning', id, {
    code: e.code,
    note: input.note,
    changes: [
      { field: 'deduction', from: before.deduction, to: e.deduction },
      { field: 'total', from: before.total, to: e.total },
    ],
  });
  return earningView(e);
}

export async function approveEarning(id: string, input: In<typeof approveEarningSchema>, by: Actor) {
  const e = await loadEarning(id);
  assertFresh(e, input.updatedAt);
  assertStatus(e, ['pending'], 'approved');
  if (e.period >= currentPeriod()) throw AppError.conflict(`${e.period} is still running — approve once the month closes`, 'PERIOD_OPEN');
  e.set({ status: 'approved', approvedAt: new Date(), approvedBy: by.name });
  await e.save();
  await audit(by, 'earning_approve', 'StallEarning', id, { code: e.code, total: e.total, changes: [{ field: 'status', from: 'pending', to: 'approved' }] });

  const requesterId = e.calculatedBy?.userId;
  if (requesterId && requesterId !== by.userId && Types.ObjectId.isValid(requesterId)) {
    const requester = (await AdminDirectoryUser.findById(requesterId).select('email status').lean()) as { email?: string; status?: string } | null;
    if (requester?.status === 'active') {
      notify(
        requester.email,
        `Payout approved: ${e.employeeName} (${e.period})`,
        `${by.name} approved ${e.code} for ${e.employeeName} (${e.employeeCode}), ${e.period}: ${rupees(e.total)} ` +
          `(fixed ${rupees(e.fixedSalary)} + incentive ${rupees(e.incentiveTotal)} − deduction ${rupees(e.deduction)}). It can now be paid.`,
      );
    }
  }
  return earningView(e);
}

export async function holdEarning(id: string, input: In<typeof holdEarningSchema>, by: Actor) {
  const e = await loadEarning(id);
  assertFresh(e, input.updatedAt);
  assertStatus(e, ['pending', 'approved'], 'put on hold');
  const from = e.status;
  e.set({ status: 'on_hold', holdReason: input.reason, approvedAt: null, approvedBy: '' });
  await e.save();
  await audit(by, 'earning_hold', 'StallEarning', id, { code: e.code, reason: input.reason, changes: [{ field: 'status', from, to: 'on_hold' }] }, 'warning');
  return earningView(e);
}

export async function releaseHold(id: string, input: In<typeof approveEarningSchema>, by: Actor) {
  const e = await loadEarning(id);
  assertFresh(e, input.updatedAt);
  assertStatus(e, ['on_hold'], 'released');
  const reason = e.holdReason;
  e.set({ status: 'pending', holdReason: '' });
  await e.save();
  await audit(by, 'earning_release_hold', 'StallEarning', id, { code: e.code, heldFor: reason, changes: [{ field: 'status', from: 'on_hold', to: 'pending' }] });
  return earningView(e);
}

export async function payEarning(id: string, input: In<typeof payEarningSchema>, by: Actor) {
  const e = await loadEarning(id);
  assertFresh(e, input.updatedAt);
  assertStatus(e, ['approved'], 'marked paid (approve it first)');
  if (input.paidOn > todayIst()) throw AppError.badRequest('Payment date can’t be in the future');
  if (input.paidOn < `${e.period}-01`) throw AppError.badRequest(`Payment date can’t be before ${e.period} started`);
  if (input.reference) {
    const dup = await StallEarning.findOne({ _id: { $ne: e._id }, paymentRef: input.reference, status: 'paid' }).select('code').lean();
    if (dup) throw AppError.conflict(`Reference ${input.reference} was already used for ${dup.code}`, 'DUPLICATE_REFERENCE');
  }
  const updated = await StallEarning.findOneAndUpdate(
    { _id: e._id, status: 'approved' },
    { $set: { status: 'paid', paidOn: input.paidOn, paymentMethod: input.method, paymentRef: input.reference, paidBy: by.name } },
    { new: true },
  );
  if (!updated) throw AppError.conflict('Someone changed this earning just now. Reload and try again.', 'STALE_RECORD');
  await audit(by, 'earning_pay', 'StallEarning', id, {
    code: e.code,
    total: e.total,
    method: input.method,
    reference: input.reference,
    changes: [
      { field: 'status', from: 'approved', to: 'paid' },
      { field: 'paidOn', from: null, to: input.paidOn },
    ],
  });
  notify(
    updated.employeeEmail || undefined,
    `Selorg payslip ${updated.period}`,
    `Hi ${updated.employeeName}, your ${updated.period} earnings of ${rupees(updated.total)} were paid on ${input.paidOn}` +
      `${input.reference ? ` (ref ${input.reference})` : ''}. Fixed ${rupees(updated.fixedSalary)} + incentive ${rupees(updated.incentiveTotal)} − deduction ${rupees(updated.deduction)}.`,
  );
  return earningView(updated);
}