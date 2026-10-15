import { Types, type PipelineStage } from 'mongoose';
import { z } from 'zod';
import { Product } from '../products/products.model';
import { ContainerStall, StallCustomerRecord, type IContainerStall } from '../stall-managers/stall.model';
import {
  StallArea,
  StallEarning,
  StallEmployee,
  StallIncentiveRule,
  StallSampleAllocation,
  nextCode,
  type IStallIncentiveRule,
  type IStallSampleAllocation,
} from './stall-network.models';
import { AppError } from '../../utils/AppError';
import { OPEN_STALL, areaByStore, assertFresh, audit, diff, escape, todayIst, type Actor } from './stall-network.service';
import type {
  createRuleSchema,
  expireRuleSchema,
  issueSamplesSchema,
  reconcileSamplesSchema,
  recordDistributionSchema,
  ruleQuerySchema,
  sampleQuerySchema,
  updateRuleSchema,
} from './stall-network.validation';

type In<S extends z.ZodTypeAny> = z.output<S>;
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
const nextDay = (day: string) => new Date(istStart(day).getTime() + 86_400_000);

// ═══ Samples ═════════════════════════════════════════════════════════════════

export async function productOptions(q?: string) {
  const filter: Record<string, unknown> = { status: 'active', isActive: true, deletedAt: null };
  if (q) {
    const rx = new RegExp(escape(q), 'i');
    filter.$or = [{ name: rx }, { sku: rx }];
  }
  const rows = await Product.find(filter).sort({ name: 1 }).limit(25).select('name sku').lean();
  return rows.map((p) => ({ id: String(p._id), name: p.name, sku: p.sku ?? '' }));
}

const remainingOf = (a: Pick<IStallSampleAllocation, 'allocatedQty' | 'distributedQty' | 'returnedQty' | 'wastageQty'>) =>
  a.allocatedQty - a.distributedQty - (a.returnedQty ?? 0) - (a.wastageQty ?? 0);

function sampleView(a: IStallSampleAllocation, areaName: string | undefined) {
  const last = a.distributions[a.distributions.length - 1];
  return {
    id: String(a._id),
    code: a.code,
    product: { id: String(a.productId), name: a.productName, sku: a.sku },
    stall: { id: String(a.stallId), code: a.stallCode, name: a.stallName },
    areaName: areaName ?? '',
    employeeName: a.employeeName,
    source: a.source,
    allocated: a.allocatedQty,
    distributed: a.distributedQty,
    returned: a.returnedQty,
    wastage: a.wastageQty,
    remaining: remainingOf(a),
    reached: a.distributions.reduce((s, d) => s + (d.interactions ?? 0), 0),
    lastDistribution: last ? { qty: last.qty, date: last.date, by: last.by } : null,
    distributions: a.distributions.slice(-10).reverse().map((d) => ({ qty: d.qty, date: d.date, interactions: d.interactions, note: d.note, by: d.by })),
    status: a.status,
    issuedOn: a.issuedOn,
    issuedBy: a.issuedBy,
    updatedAt: a.updatedAt,
  };
}

export async function listSamples(query: In<typeof sampleQuerySchema>) {
  const scope: Record<string, unknown> = {};
  const stallMatch: Record<string, unknown> = { status: { $ne: 'inactive' } };
  if (query.areaId) {
    const area = await StallArea.findById(query.areaId).select('darkStoreId').lean();
    const darkStoreId = area?.darkStoreId ?? null;
    scope.darkStoreId = darkStoreId;
    stallMatch.darkStoreId = darkStoreId;
  }
  if (query.q) {
    const rx = new RegExp(escape(query.q), 'i');
    scope.$or = [{ productName: rx }, { sku: rx }, { stallCode: rx }, { stallName: rx }, { code: rx }];
  }
  const today = todayIst();
  const [all, areas, stallDocs] = await Promise.all([
    StallSampleAllocation.find(scope).sort({ createdAt: -1 }).limit(500).lean<IStallSampleAllocation[]>(),
    StallArea.find().select('name darkStoreId').lean(),
    ContainerStall.find(stallMatch).sort({ createdAt: -1, code: 1 }).select('code name status areaName darkStoreName employeeId').lean<IContainerStall[]>(),
  ]);
  const areaBy = new Map(areas.map((a) => [String(a.darkStoreId), a.name]));
  const counts = { all: all.length, active: 0, exhausted: 0, reconciled: 0 };
  for (const a of all) counts[a.status] += 1;
  const active = all.filter((a) => a.status === 'active');
  const [allocStats, employees] = await Promise.all([
    stallDocs.length
      ? StallSampleAllocation.aggregate<{ _id: Types.ObjectId; allocations: number; active: number; distributed: number; remaining: number }>([
          { $match: { stallId: { $in: stallDocs.map((s) => s._id) } } },
          {
            $group: {
              _id: '$stallId',
              allocations: { $sum: 1 },
              active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
              distributed: { $sum: '$distributedQty' },
              remaining: {
                $sum: {
                  $cond: [
                    { $eq: ['$status', 'active'] },
                    { $subtract: ['$allocatedQty', { $add: ['$distributedQty', { $ifNull: ['$returnedQty', 0] }, { $ifNull: ['$wastageQty', 0] }] }] },
                    0,
                  ],
                },
              },
            },
          },
        ])
      : Promise.resolve([]),
    StallEmployee.find({ _id: { $in: stallDocs.map((s) => s.employeeId).filter(Boolean) } }).select('name').lean(),
  ]);
  const statsByStall = new Map(allocStats.map((row) => [String(row._id), row]));
  const employeeById = new Map(employees.map((e) => [String(e._id), e.name]));
  return {
    rows: all.filter((a) => query.tab === 'all' || a.status === query.tab).map((a) => sampleView(a, areaBy.get(String(a.darkStoreId)))),
    tabCounts: counts,
    kpis: {
      activeAllocations: active.length,
      unitsAtStalls: active.reduce((s, a) => s + remainingOf(a), 0),
      distributedToday: all.reduce((s, a) => s + a.distributions.filter((d) => d.date === today).reduce((x, d) => x + d.qty, 0), 0),
      distributedTotal: all.reduce((s, a) => s + a.distributedQty, 0),
      customersReached: all.reduce((s, a) => s + a.distributions.reduce((x, d) => x + (d.interactions ?? 0), 0), 0),
      exhausted: counts.exhausted,
    },
    stalls: stallDocs.map((s) => {
      const stats = statsByStall.get(String(s._id));
      return {
        id: String(s._id),
        code: s.code,
        name: s.name,
        status: s.status,
        areaName: s.areaName || s.darkStoreName || '',
        employeeName: s.employeeId ? employeeById.get(String(s.employeeId)) ?? '' : '',
        allocations: stats?.allocations ?? 0,
        active: stats?.active ?? 0,
        remaining: stats?.remaining ?? 0,
        distributed: stats?.distributed ?? 0,
      };
    }),
  };
}

async function loadAllocation(id: string) {
  const a = await StallSampleAllocation.findById(id);
  if (!a) throw AppError.notFound('Sample allocation', id);
  return a;
}

export async function issueSamples(input: In<typeof issueSamplesSchema>, by: Actor) {
  const [product, stall] = await Promise.all([
    Product.findOne({ _id: input.productId, status: 'active', isActive: true, deletedAt: null }).select('name sku').lean(),
    ContainerStall.findById(input.stallId).lean<IContainerStall>(),
  ]);
  if (!product) throw AppError.badRequest('Choose an active product from the catalogue');
  if (!stall) throw AppError.notFound('Container stall', input.stallId);
  if (stall.status !== 'active') throw AppError.conflict(`${stall.code} is not active — samples go to active stalls only`, 'STALL_NOT_ACTIVE');
  const open = await StallSampleAllocation.findOne({ stallId: stall._id, productId: product._id, status: 'active' }).select('code allocatedQty distributedQty returnedQty wastageQty').lean();
  if (open) {
    throw AppError.conflict(`${open.code} at ${stall.code} still has ${remainingOf(open)} unit(s) of ${product.name}. Record distribution or reconcile it first.`, 'ALLOCATION_OPEN');
  }
  const employee = stall.employeeId ? await StallEmployee.findById(stall.employeeId).select('name').lean() : null;
  const allocation = await StallSampleAllocation.create({
    code: await nextCode('sample'),
    productId: product._id,
    productName: product.name,
    sku: product.sku ?? '',
    stallId: stall._id,
    stallCode: stall.code,
    stallName: stall.name,
    darkStoreId: stall.darkStoreId,
    employeeId: employee ? stall.employeeId : null,
    employeeName: employee?.name ?? '',
    source: input.source,
    allocatedQty: input.qty,
    issuedOn: todayIst(),
    issuedBy: by.name,
    note: input.note ?? '',
  });
  await audit(by, 'samples_issue', 'StallSampleAllocation', String(allocation._id), {
    code: allocation.code,
    product: product.name,
    stall: stall.code,
    qty: input.qty,
    source: input.source,
  });
  return allocation;
}

export async function recordDistribution(id: string, input: In<typeof recordDistributionSchema>, by: Actor) {
  const a = await loadAllocation(id);
  if (a.status !== 'active') throw AppError.conflict(`${a.code} is ${a.status} — nothing left to hand out`, 'ALLOCATION_CLOSED');
  if (input.date > todayIst()) throw AppError.badRequest('Distribution date can’t be in the future');
  if (input.date < a.issuedOn) throw AppError.badRequest(`Distribution date can’t be before the samples were issued (${a.issuedOn})`);
  const left = remainingOf(a);
  if (input.qty > left) throw AppError.badRequest(`Only ${left} unit(s) left in ${a.code}`);

  const updated = await StallSampleAllocation.findOneAndUpdate(
    { _id: a._id, status: 'active', distributedQty: a.distributedQty },
    {
      $inc: { distributedQty: input.qty },
      $push: { distributions: { qty: input.qty, date: input.date, interactions: input.interactions, note: input.note ?? '', by: by.name, at: new Date() } },
    },
    { new: true },
  );
  if (!updated) throw AppError.conflict('Someone recorded a distribution on this allocation just now. Reload and try again.', 'STALE_RECORD');
  if (remainingOf(updated) === 0) {
    updated.status = 'exhausted';
    await updated.save();
  }
  await audit(by, 'samples_distribute', 'StallSampleAllocation', id, {
    code: a.code,
    qty: input.qty,
    date: input.date,
    interactions: input.interactions,
    changes: [
      { field: 'distributedQty', from: a.distributedQty, to: updated.distributedQty },
      ...(updated.status !== a.status ? [{ field: 'status', from: a.status, to: updated.status }] : []),
    ],
  });
  return updated;
}

export async function reconcileSamples(id: string, input: In<typeof reconcileSamplesSchema>, by: Actor) {
  const a = await loadAllocation(id);
  if (a.status === 'reconciled') throw AppError.conflict(`${a.code} is already reconciled`, 'NO_CHANGE');
  const accounted = a.distributedQty + input.returned + input.wastage;
  if (accounted !== a.allocatedQty) {
    throw AppError.badRequest(`Distributed ${a.distributedQty} + returned ${input.returned} + wasted ${input.wastage} = ${accounted}, but ${a.allocatedQty} were issued`);
  }
  const from = a.status;
  a.set({ returnedQty: input.returned, wastageQty: input.wastage, status: 'reconciled', reconciledAt: new Date(), reconciledBy: by.name });
  await a.save();
  await audit(by, 'samples_reconcile', 'StallSampleAllocation', id, {
    code: a.code,
    note: input.note,
    changes: [
      { field: 'status', from, to: 'reconciled' },
      { field: 'returnedQty', from: 0, to: input.returned },
      { field: 'wastageQty', from: 0, to: input.wastage },
    ],
  });
  return a;
}

// ═══ Incentive rules ═════════════════════════════════════════════════════════

const METRIC_MATCH: Record<IStallIncentiveRule['metric'], Record<string, unknown>> = {
  first_orders: { orderPlaced: true },
  registrations: { $or: [{ registered: true }, { orderPlaced: true }] },
  app_downloads: { appDownloaded: true },
  interactions: {},
};

/** What one rule pays each stall employee for conversions recorded in [fromDay, toDay] (IST, inclusive). */
export async function ruleEarnings(rule: IStallIncentiveRule, fromDay: string, toDay: string): Promise<Map<string, { units: number; payout: number }>> {
  const start = fromDay > rule.effectiveFrom ? fromDay : rule.effectiveFrom;
  const end = rule.effectiveTo && rule.effectiveTo < toDay ? rule.effectiveTo : toDay;
  const out = new Map<string, { units: number; payout: number }>();
  if (start > end) return out;
  const match: Record<string, unknown> = { employeeId: { $type: 'objectId' }, createdAt: { $gte: istStart(start), $lt: nextDay(end) }, ...METRIC_MATCH[rule.metric] };
  if (rule.stallId) match.stallId = rule.stallId;
  else if (rule.areaId) {
    const area = await StallArea.findById(rule.areaId).select('darkStoreId').lean();
    if (!area) return out;
    match.darkStoreId = area.darkStoreId;
  }
  const bucket = rule.type === 'threshold' && rule.period === 'daily' ? { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } } : 'all';
  const pipeline: PipelineStage[] = [
    { $match: match },
    { $group: { _id: { e: '$employeeId', b: bucket }, n: { $sum: 1 } } },
  ];
  const groups = await StallCustomerRecord.aggregate<{ _id: { e: Types.ObjectId }; n: number }>(pipeline);
  for (const g of groups) {
    const key = String(g._id.e);
    const cur = out.get(key) ?? { units: 0, payout: 0 };
    cur.units += g.n;
    cur.payout += rule.type === 'per_unit' ? g.n * rule.amount : g.n >= rule.threshold ? rule.amount : 0;
    out.set(key, cur);
  }
  return out;
}

/** Matching customer records in the window, including stalls that have no employee yet. */
async function ruleUnitCount(rule: IStallIncentiveRule, fromDay: string, toDay: string): Promise<number> {
  const start = fromDay > rule.effectiveFrom ? fromDay : rule.effectiveFrom;
  const end = rule.effectiveTo && rule.effectiveTo < toDay ? rule.effectiveTo : toDay;
  if (start > end) return 0;
  const match: Record<string, unknown> = { createdAt: { $gte: istStart(start), $lt: nextDay(end) }, ...METRIC_MATCH[rule.metric] };
  if (rule.stallId) match.stallId = rule.stallId;
  else if (rule.areaId) {
    const area = await StallArea.findById(rule.areaId).select('darkStoreId').lean();
    if (!area) return 0;
    match.darkStoreId = area.darkStoreId;
  }
  return StallCustomerRecord.countDocuments(match);
}

const monthStart = (day: string) => `${day.slice(0, 7)}-01`;

function ruleSnapshot(r: IStallIncentiveRule) {
  return {
    name: r.name,
    metric: r.metric,
    type: r.type,
    threshold: r.threshold,
    amount: r.amount,
    period: r.period,
    areaId: r.areaId ? String(r.areaId) : null,
    stallId: r.stallId ? String(r.stallId) : null,
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
  };
}

export async function listRules(query: In<typeof ruleQuerySchema>) {
  const filter: Record<string, unknown> = {};
  if (query.q) {
    const rx = new RegExp(escape(query.q), 'i');
    filter.$or = [{ name: rx }, { code: rx }];
  }
  const today = todayIst();
  const from = monthStart(today);
  const [rules, areas] = await Promise.all([
    StallIncentiveRule.find(filter).sort({ status: 1, createdAt: -1 }).lean<IStallIncentiveRule[]>(),
    StallArea.find().select('name code').lean(),
  ]);
  const namedStalls = await ContainerStall.find({ _id: { $in: rules.map((r) => r.stallId).filter(Boolean) } }).select('name code').lean();
  const stallBy = new Map(namedStalls.map((s) => [String(s._id), s]));
  const areaBy = new Map(areas.map((a) => [String(a._id), `${a.name} (${a.code})`]));
  const counts = { all: rules.length, active: 0, draft: 0, expired: 0 };
  for (const r of rules) counts[r.status] += 1;
  const activeRules = rules.filter((r) => r.status === 'active');
  const [earnedByRule, unitsByRule] = await Promise.all([
    Promise.all(activeRules.map(async (r) => [String(r._id), await ruleEarnings(r, from, today)] as const)),
    Promise.all(activeRules.map(async (r) => [String(r._id), await ruleUnitCount(r, from, today)] as const)),
  ]);
  const earned = new Map(earnedByRule);
  const units = new Map(unitsByRule);

  const rows = rules.map((r) => {
    const pay = earned.get(String(r._id));
    const qualifying = pay ? [...pay.values()].filter((v) => v.payout > 0) : [];
    const stall = r.stallId ? stallBy.get(String(r.stallId)) : undefined;
    return {
      id: String(r._id),
      code: r.code,
      ...ruleSnapshot(r),
      areaName: r.areaId ? areaBy.get(String(r.areaId)) ?? 'Removed area' : 'All stalls',
      stallName: stall ? `${stall.name} (${stall.code})` : r.stallId ? 'Removed stall' : '',
      status: r.status,
      version: r.version,
      history: r.versions
        .slice()
        .reverse()
        .map((v) => ({ version: v.version, changedBy: v.changedBy, changedAt: v.changedAt, note: v.note, snapshot: v.snapshot })),
      monthToDate: {
        employees: qualifying.length,
        payout: qualifying.reduce((s, v) => s + v.payout, 0),
        units: units.get(String(r._id)) ?? 0,
      },
      activatedBy: r.activatedBy,
      createdBy: r.createdBy,
      updatedAt: r.updatedAt,
    };
  });
  const listed = query.tab === 'all' ? rows : rows.filter((r) => r.status === query.tab);
  return {
    rows: listed,
    tabCounts: counts,
    kpis: {
      active: counts.active,
      drafts: counts.draft,
      expired: counts.expired,
      areaSpecific: rules.filter((r) => r.status === 'active' && r.areaId).length,
      monthToDatePayout: rows.reduce((s, r) => s + r.monthToDate.payout, 0),
      employeesEarning: new Set(activeRules.flatMap((r) => [...(earned.get(String(r._id))?.entries() ?? [])].filter(([, v]) => v.payout > 0).map(([k]) => k))).size,
    },
  };
}

async function loadRule(id: string) {
  const r = await StallIncentiveRule.findById(id);
  if (!r) throw AppError.notFound('Incentive rule', id);
  return r;
}

async function assertRuleNameFree(name: string, exceptId?: string) {
  const clash = await StallIncentiveRule.findOne({ name: new RegExp(`^${escape(name.trim())}$`, 'i') }).select('_id code').lean();
  if (clash && String(clash._id) !== exceptId) throw AppError.conflict(`${clash.code} is already called "${name.trim()}"`, 'DUPLICATE_NAME');
}

async function assertAreaUsable(areaId: string | null | undefined) {
  if (!areaId) return;
  const area = await StallArea.findById(areaId).select('status code').lean();
  if (!area) throw AppError.badRequest('Choose an existing area');
  if (area.status === 'inactive') throw AppError.badRequest(`${area.code} is inactive`);
}

/** Two active rules paying for the same thing in the same place and overlapping window would double-pay. */
async function assertNoOverlap(r: IStallIncentiveRule) {
  const others = await StallIncentiveRule.find({
    _id: { $ne: r._id },
    status: 'active',
    metric: r.metric,
    type: r.type,
    period: r.period,
    areaId: r.areaId ?? null,
    stallId: r.stallId ?? null,
  })
    .select('code effectiveFrom effectiveTo')
    .lean();
  const end = r.effectiveTo ?? '9999-12-31';
  const clash = others.find((o) => o.effectiveFrom <= end && (o.effectiveTo ?? '9999-12-31') >= r.effectiveFrom);
  if (clash) throw AppError.conflict(`${clash.code} already pays for this metric in the same scope and dates. Expire it or narrow the dates.`, 'RULE_OVERLAP');
}

/** A chosen stall is kept even when it is still planned or being set up. Deactivated stalls are rejected. */
async function resolveStall(stallId: string | null | undefined): Promise<{ stallId: Types.ObjectId | null; areaId: Types.ObjectId | null }> {
  if (!stallId) return { stallId: null, areaId: null };
  const stall = await ContainerStall.findOne({ _id: stallId, ...OPEN_STALL }).select('darkStoreId').lean<IContainerStall>();
  if (!stall) throw AppError.badRequest('Choose an open stall');
  const area = (await areaByStore()).get(String(stall.darkStoreId));
  return { stallId: new Types.ObjectId(stallId), areaId: area?._id ?? null };
}

export async function createRule(input: In<typeof createRuleSchema>, by: Actor) {
  await assertRuleNameFree(input.name);
  const target = await resolveStall(input.stallId);
  if (!input.stallId) await assertAreaUsable(input.areaId);
  if (input.effectiveTo && input.effectiveTo < todayIst()) throw AppError.badRequest('End date can’t be in the past');
  const rule = await StallIncentiveRule.create({
    code: await nextCode('rule'),
    ...input,
    threshold: input.type === 'per_unit' ? 1 : input.threshold,
    stallId: target.stallId,
    areaId: input.stallId ? target.areaId : input.areaId ? new Types.ObjectId(input.areaId) : null,
    createdBy: by.name,
  });
  await audit(by, 'incentive_rule_create', 'StallIncentiveRule', String(rule._id), { code: rule.code, ...ruleSnapshot(rule) });
  return rule;
}

export async function updateRule(id: string, input: In<typeof updateRuleSchema>, by: Actor) {
  const rule = await loadRule(id);
  assertFresh(rule, input.updatedAt);
  if (rule.status === 'expired') throw AppError.conflict(`${rule.code} has expired — create a new rule instead`, 'RULE_EXPIRED');
  const before = ruleSnapshot(rule);
  if (input.name && input.name !== rule.name) await assertRuleNameFree(input.name, id);
  if (input.stallId) await resolveStall(input.stallId);
  else if (input.areaId !== undefined) await assertAreaUsable(input.areaId);
  if (rule.status === 'active' && input.effectiveFrom && input.effectiveFrom !== rule.effectiveFrom && input.effectiveFrom < todayIst()) {
    throw AppError.badRequest('An active rule’s start date can’t move into the past');
  }
  const nextEnd = input.effectiveTo !== undefined ? input.effectiveTo : rule.effectiveTo;
  if (nextEnd && nextEnd !== rule.effectiveTo && nextEnd < todayIst()) throw AppError.badRequest('End date can’t be in the past');
  if (nextEnd && (input.effectiveFrom ?? rule.effectiveFrom) > nextEnd) throw AppError.badRequest('End date must be on or after the start date');

  for (const k of ['name', 'metric', 'type', 'threshold', 'amount', 'period', 'effectiveFrom', 'effectiveTo'] as const) {
    if (input[k] !== undefined) rule.set(k, input[k]);
  }
  if (input.stallId !== undefined) {
    const target = await resolveStall(input.stallId);
    rule.stallId = target.stallId;
    rule.areaId = input.stallId ? target.areaId : input.areaId !== undefined ? (input.areaId ? new Types.ObjectId(input.areaId) : null) : null;
  } else if (input.areaId !== undefined) rule.areaId = input.areaId ? new Types.ObjectId(input.areaId) : null;
  if (rule.type === 'per_unit') rule.threshold = 1;

  const changes = diff(before, ruleSnapshot(rule), Object.keys(before));
  if (!changes.length) throw AppError.badRequest('Nothing changed');
  if (rule.status === 'active') {
    await assertNoOverlap(rule);
    rule.versions.push({ version: rule.version, snapshot: before, changedBy: by.name, changedAt: new Date(), note: input.changeNote ?? '' });
    rule.version += 1;
  }
  await rule.save();
  await audit(by, 'incentive_rule_update', 'StallIncentiveRule', id, { code: rule.code, version: rule.version, changes, note: input.changeNote ?? null }, rule.status === 'active' ? 'warning' : undefined);
  return rule;
}

export async function activateRule(id: string, by: Actor) {
  const rule = await loadRule(id);
  if (rule.status !== 'draft') throw AppError.conflict(`${rule.code} is ${rule.status} — only drafts can be activated`, 'NO_CHANGE');
  if (rule.effectiveTo && rule.effectiveTo < todayIst()) throw AppError.badRequest('This rule’s window has already ended — move the dates first');
  await assertAreaUsable(rule.areaId ? String(rule.areaId) : null);
  await assertNoOverlap(rule);
  rule.set({ status: 'active', activatedBy: by.name, activatedAt: new Date() });
  await rule.save();
  await audit(by, 'incentive_rule_activate', 'StallIncentiveRule', id, { code: rule.code, changes: [{ field: 'status', from: 'draft', to: 'active' }] });
  return rule;
}

export async function expireRule(id: string, input: In<typeof expireRuleSchema>, by: Actor) {
  const rule = await loadRule(id);
  if (rule.status !== 'active') throw AppError.conflict(`${rule.code} is ${rule.status} — only active rules can be expired`, 'NO_CHANGE');
  const today = todayIst();
  const to = rule.effectiveTo && rule.effectiveTo < today ? rule.effectiveTo : today;
  const fromTo = rule.effectiveTo;
  rule.set({ status: 'expired', effectiveTo: to < rule.effectiveFrom ? rule.effectiveFrom : to, expiredAt: new Date() });
  await rule.save();
  await audit(
    by,
    'incentive_rule_expire',
    'StallIncentiveRule',
    id,
    { code: rule.code, note: input.note, changes: [{ field: 'status', from: 'active', to: 'expired' }, { field: 'effectiveTo', from: fromTo, to: rule.effectiveTo }] },
    'warning',
  );
  return rule;
}

export async function deleteRule(id: string, by: Actor) {
  const rule = await loadRule(id);
  if (rule.status === 'active') throw AppError.conflict(`${rule.code} is active — expire it before deleting`, 'RULE_ACTIVE');
  const paidOut = await StallEarning.countDocuments({ 'incentives.ruleId': rule._id });
  if (paidOut) throw AppError.conflict(`${rule.code} is part of ${paidOut} employee earning(s) — keep it for the payout record`, 'RULE_IN_USE');
  await rule.deleteOne();
  await audit(by, 'incentive_rule_delete', 'StallIncentiveRule', id, { code: rule.code, status: rule.status, ...ruleSnapshot(rule) }, 'warning');
  return { id };
}
