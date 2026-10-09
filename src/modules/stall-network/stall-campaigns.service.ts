import { Types } from 'mongoose';
import { z } from 'zod';
import { ContainerStall, StallCustomerRecord, type IContainerStall } from '../stall-managers/stall.model';
import { AdminDirectoryUser } from '../admin/admin-directory.model';
import { StallAd, StallArea, StallEmployee, nextCode, type IStallAd } from './stall-network.models';
import { AppError } from '../../utils/AppError';
import { OPEN_STALL, assertFresh, audit, diff, escape, notify, startOfTodayIst, todayIst, type Actor } from './stall-network.service';
import type { adQuerySchema, conversionQuerySchema, createAdSchema, createConversionSchema, endAdSchema, updateAdSchema } from './stall-network.validation';

type In<S extends z.ZodTypeAny> = z.output<S>;
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
const istEndExclusive = (day: string) => new Date(istStart(day).getTime() + 86_400_000);
const rate = (num: number, den: number) => (den ? Math.round((num / den) * 1000) / 10 : 0);

// ═══ Conversions ═════════════════════════════════════════════════════════════

type FunnelRow = { appDownloaded: boolean; registered?: boolean; orderPlaced: boolean };
function funnelStatus(r: FunnelRow): { key: string; label: string } {
  if (r.orderPlaced) return { key: 'completed', label: 'First order placed' };
  if (r.registered) return { key: 'registered_no_order', label: 'Registered, no order' };
  if (r.appDownloaded) return { key: 'dropped', label: 'Downloaded, not registered' };
  return { key: 'interaction', label: 'Interaction only' };
}

const TAB_MATCH: Record<string, () => Record<string, unknown>> = {
  all: () => ({}),
  today: () => ({ createdAt: { $gte: startOfTodayIst() } }),
  completed: () => ({ orderPlaced: true }),
  dropped: () => ({ appDownloaded: true, registered: { $ne: true }, orderPlaced: false }),
  registered_no_order: () => ({ registered: true, orderPlaced: false }),
};

export async function listConversions(query: In<typeof conversionQuerySchema>) {
  const scope: Record<string, unknown> = {};
  const stallMatch: Record<string, unknown> = { status: { $ne: 'inactive' } };
  if (query.areaId) {
    const area = await StallArea.findById(query.areaId).select('darkStoreId').lean();
    const darkStoreId = area?.darkStoreId ?? null;
    stallMatch.darkStoreId = darkStoreId;
    if (!query.stallId) scope.darkStoreId = darkStoreId;
  }
  if (query.stallId) scope.stallId = new Types.ObjectId(query.stallId);
  if (query.q) {
    const rx = new RegExp(escape(query.q), 'i');
    scope.$and = [{ $or: [{ customerName: rx }, { phone: rx }, { stallCode: rx }, { locality: rx }] }];
  }
  const match = { ...scope, ...TAB_MATCH[query.tab]() };
  const today = startOfTodayIst();

  const [total, rows, todayStats, tabCounts, lifetime, stallDocs] = await Promise.all([
    StallCustomerRecord.countDocuments(match),
    StallCustomerRecord.find(match)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    StallCustomerRecord.aggregate<{ n: number; downloads: number; registered: number; orders: number }>([
      { $match: { ...scope, createdAt: { $gte: today } } },
      {
        $group: {
          _id: null,
          n: { $sum: 1 },
          downloads: { $sum: { $cond: ['$appDownloaded', 1, 0] } },
          registered: { $sum: { $cond: [{ $or: ['$registered', '$orderPlaced'] }, 1, 0] } },
          orders: { $sum: { $cond: ['$orderPlaced', 1, 0] } },
        },
      },
    ]),
    Promise.all(Object.entries(TAB_MATCH).map(async ([tab, m]) => [tab, await StallCustomerRecord.countDocuments({ ...scope, ...m() })] as const)),
    StallCustomerRecord.countDocuments({ ...scope, orderPlaced: true }),
    ContainerStall.find(stallMatch).sort({ createdAt: -1, code: 1 }).select('code name status areaName darkStoreName employeeId createdAt').lean<IContainerStall[]>(),
  ]);
  const t = todayStats[0] ?? { n: 0, downloads: 0, registered: 0, orders: 0 };
  const [stallStats, employees] = await Promise.all([
    stallDocs.length
      ? StallCustomerRecord.aggregate<{ _id: Types.ObjectId; customers: number; today: number; downloads: number; orders: number }>([
          { $match: { stallId: { $in: stallDocs.map((s) => s._id) } } },
          {
            $group: {
              _id: '$stallId',
              customers: { $sum: 1 },
              today: { $sum: { $cond: [{ $gte: ['$createdAt', today] }, 1, 0] } },
              downloads: { $sum: { $cond: ['$appDownloaded', 1, 0] } },
              orders: { $sum: { $cond: ['$orderPlaced', 1, 0] } },
            },
          },
        ])
      : Promise.resolve([]),
    StallEmployee.find({ _id: { $in: stallDocs.map((s) => s.employeeId).filter(Boolean) } }).select('name').lean(),
  ]);
  const statsByStall = new Map(stallStats.map((row) => [String(row._id), row]));
  const employeeById = new Map(employees.map((e) => [String(e._id), e.name]));

  return {
    rows: rows.map((r) => ({
      id: String(r._id),
      code: `CV-${String(r._id).slice(-6).toUpperCase()}`,
      stall: { id: String(r.stallId), code: r.stallCode, name: r.stallName },
      areaName: r.areaName,
      employeeName: r.employeeName || '',
      customerName: r.customerName,
      phone: r.phone,
      locality: r.locality,
      appDownloaded: r.appDownloaded,
      registered: !!r.registered || r.orderPlaced,
      orderPlaced: r.orderPlaced,
      status: funnelStatus(r),
      source: r.source ?? 'stall_manager',
      recordedBy: r.recordedBy || r.managerName || '',
      recordedAt: r.createdAt,
    })),
    page: query.page,
    limit: query.limit,
    total,
    tabCounts: Object.fromEntries(tabCounts),
    kpis: {
      interactionsToday: t.n,
      downloadsToday: t.downloads,
      registeredToday: t.registered,
      firstOrdersToday: t.orders,
      conversionRateToday: rate(t.orders, t.n),
      lifetimeConversions: lifetime,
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
        customers: stats?.customers ?? 0,
        today: stats?.today ?? 0,
        downloads: stats?.downloads ?? 0,
        firstOrders: stats?.orders ?? 0,
        createdAt: s.createdAt,
      };
    }),
  };
}

export async function createConversion(input: In<typeof createConversionSchema>, by: Actor) {
  const stall = await ContainerStall.findById(input.stallId).lean<IContainerStall>();
  if (!stall) throw AppError.notFound('Container stall', input.stallId);
  if (stall.status !== 'active') throw AppError.conflict(`${stall.code} is not active — only active stalls record conversions`, 'STALL_NOT_ACTIVE');
  const existing = await StallCustomerRecord.findOne({ phone: input.phone }).select('stallCode createdAt').lean();
  if (existing) {
    const on = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }).format(existing.createdAt);
    throw AppError.conflict(`${input.phone} was already recorded at ${existing.stallCode} on ${on}. A customer converts only once.`, 'DUPLICATE_CUSTOMER');
  }
  const employee = stall.employeeId ? await StallEmployee.findById(stall.employeeId).select('name').lean() : null;
  const record = await StallCustomerRecord.create({
    stallId: stall._id,
    stallCode: stall.code,
    stallName: stall.name,
    darkStoreId: stall.darkStoreId,
    darkStoreCode: stall.darkStoreCode,
    darkStoreName: stall.darkStoreName,
    areaName: stall.areaName,
    employeeId: employee ? stall.employeeId : null,
    employeeName: employee?.name ?? '',
    source: 'admin',
    recordedBy: by.name,
    customerName: input.customerName,
    phone: input.phone,
    locality: input.locality,
    appDownloaded: input.appDownloaded,
    registered: input.registered || input.orderPlaced,
    orderPlaced: input.orderPlaced,
    notes: input.notes ?? '',
  });
  await audit(by, 'conversion_create', 'StallCustomerRecord', String(record._id), {
    stall: stall.code,
    employee: employee?.name ?? null,
    funnel: funnelStatus(record).label,
  });
  return record;
}

// ═══ Advertisements ══════════════════════════════════════════════════════════

export type AdStatus = 'draft' | 'scheduled' | 'running' | 'ended';
export function adStatus(ad: Pick<IStallAd, 'state' | 'startDate' | 'endDate'>, today = todayIst()): AdStatus {
  if (ad.state === 'draft') return 'draft';
  if (ad.state === 'ended' || today > ad.endDate) return 'ended';
  return today < ad.startDate ? 'scheduled' : 'running';
}

async function targetStalls(ad: Pick<IStallAd, 'scope' | 'areaIds' | 'stallIds'>): Promise<IContainerStall[]> {
  if (ad.scope === 'all') return ContainerStall.find(OPEN_STALL).select('code name darkStoreId managerUserId').lean<IContainerStall[]>();
  if (ad.scope === 'areas') {
    const areas = await StallArea.find({ _id: { $in: ad.areaIds } }).select('darkStoreId').lean();
    return ContainerStall.find({ darkStoreId: { $in: areas.map((a) => a.darkStoreId) }, ...OPEN_STALL })
      .select('code name darkStoreId managerUserId')
      .lean<IContainerStall[]>();
  }
  return ContainerStall.find({ _id: { $in: ad.stallIds }, ...OPEN_STALL }).select('code name darkStoreId managerUserId').lean<IContainerStall[]>();
}

/** Keeps only the target list the scope uses and rejects unknown or retired areas / stalls. */
async function normaliseTargets(scope: IStallAd['scope'], areaIds: string[], stallIds: string[]) {
  if (scope === 'areas') {
    const unique = [...new Set(areaIds)];
    const areas = await StallArea.find({ _id: { $in: unique }, status: { $ne: 'inactive' } }).select('_id').lean();
    if (areas.length !== unique.length) throw AppError.badRequest('One or more chosen areas no longer exist or are inactive');
    return { areaIds: unique.map((id) => new Types.ObjectId(id)), stallIds: [] };
  }
  if (scope === 'stalls') {
    const unique = [...new Set(stallIds)];
    const stalls = await ContainerStall.find({ _id: { $in: unique }, ...OPEN_STALL }).select('_id').lean();
    if (stalls.length !== unique.length) throw AppError.badRequest('One or more chosen stalls no longer exist or are deactivated');
    return { areaIds: [], stallIds: unique.map((id) => new Types.ObjectId(id)) };
  }
  return { areaIds: [], stallIds: [] };
}

async function adView(ad: IStallAd, areaNames: Map<string, string>, today: string) {
  const stalls = await targetStalls(ad);
  const from = istStart(ad.startDate);
  const to = istEndExclusive(ad.endDate < today ? ad.endDate : today);
  const status = adStatus(ad, today);
  const interactions =
    status === 'draft' || status === 'scheduled' || !stalls.length
      ? 0
      : await StallCustomerRecord.countDocuments({ stallId: { $in: stalls.map((s) => s._id) }, createdAt: { $gte: from, $lt: to } });
  return {
    id: String(ad._id),
    code: ad.code,
    title: ad.title,
    type: ad.type,
    campaign: ad.campaign,
    creative: ad.creative,
    scope: ad.scope,
    areaIds: ad.areaIds.map(String),
    stallIds: ad.stallIds.map(String),
    coveredStallIds: stalls.map((s) => String(s._id)),
    areas: ad.scope === 'all' ? 'All areas' : ad.scope === 'areas' ? ad.areaIds.map((id) => areaNames.get(String(id)) ?? '—').join(', ') : '—',
    stallCount: stalls.length,
    stallCodes: stalls.slice(0, 6).map((s) => s.code),
    startDate: ad.startDate,
    endDate: ad.endDate,
    budget: ad.budget,
    interactions,
    status,
    endReason: ad.endReason,
    createdBy: ad.createdBy,
    updatedAt: ad.updatedAt,
  };
}

export async function listAds(query: In<typeof adQuerySchema>) {
  const today = todayIst();
  const [ads, areas, stallDocs] = await Promise.all([
    StallAd.find().sort({ createdAt: -1 }).lean<IStallAd[]>(),
    StallArea.find().select('name').lean(),
    ContainerStall.find(OPEN_STALL).sort({ createdAt: -1, code: 1 }).select('code name status areaName darkStoreName employeeId').lean<IContainerStall[]>(),
  ]);
  const areaNames = new Map(areas.map((a) => [String(a._id), a.name]));
  const views = await Promise.all(ads.map((ad) => adView(ad, areaNames, today)));
  const rx = query.q ? new RegExp(escape(query.q), 'i') : null;
  const matched = rx ? views.filter((v) => rx.test(v.title) || rx.test(v.campaign) || rx.test(v.code)) : views;
  const counts = { all: matched.length, running: 0, scheduled: 0, draft: 0, ended: 0 };
  for (const v of matched) counts[v.status] += 1;
  const running = matched.filter((v) => v.status === 'running');
  const coveredStalls = new Set(views.filter((v) => v.status === 'running').flatMap((v) => v.coveredStallIds));
  const employees = await StallEmployee.find({ _id: { $in: stallDocs.map((s) => s.employeeId).filter(Boolean) } }).select('name').lean();
  const employeeById = new Map(employees.map((e) => [String(e._id), e.name]));
  const coverage = new Map(stallDocs.map((s) => [String(s._id), { ads: 0, running: 0, scheduled: 0, drafts: 0 }]));
  for (const v of views) {
    for (const id of v.coveredStallIds) {
      const row = coverage.get(id);
      if (!row) continue;
      row.ads += 1;
      if (v.status === 'running') row.running += 1;
      else if (v.status === 'scheduled') row.scheduled += 1;
      else if (v.status === 'draft') row.drafts += 1;
    }
  }
  return {
    rows: query.tab === 'all' ? matched : matched.filter((v) => v.status === query.tab),
    tabCounts: counts,
    kpis: {
      running: counts.running,
      scheduled: counts.scheduled,
      drafts: counts.draft,
      stallsCovered: coveredStalls.size,
      liveInteractions: running.reduce((s, v) => s + v.interactions, 0),
      liveBudget: running.reduce((s, v) => s + v.budget, 0),
    },
    stalls: stallDocs.map((s) => {
      const stats = coverage.get(String(s._id)) ?? { ads: 0, running: 0, scheduled: 0, drafts: 0 };
      return {
        id: String(s._id),
        code: s.code,
        name: s.name,
        status: s.status,
        areaName: s.areaName || s.darkStoreName || '',
        employeeName: s.employeeId ? employeeById.get(String(s.employeeId)) ?? '' : '',
        ads: stats.ads,
        running: stats.running,
        scheduled: stats.scheduled,
        drafts: stats.drafts,
      };
    }),
  };
}

async function loadAd(id: string) {
  const ad = await StallAd.findById(id);
  if (!ad) throw AppError.notFound('Advertisement', id);
  return ad;
}

const AD_FIELDS = ['title', 'type', 'campaign', 'creative', 'scope', 'areaIds', 'stallIds', 'startDate', 'endDate', 'budget'];
const snapshot = (ad: IStallAd) => {
  const o = ad.toObject() as unknown as Record<string, unknown>;
  return { ...o, areaIds: (o.areaIds as unknown[]).map(String).join(','), stallIds: (o.stallIds as unknown[]).map(String).join(',') };
};

export async function createAd(input: In<typeof createAdSchema>, by: Actor) {
  if (input.startDate < todayIst()) throw AppError.badRequest('Start date can’t be in the past');
  const targets = await normaliseTargets(input.scope, input.areaIds, input.stallIds);
  const ad = await StallAd.create({
    code: await nextCode('ad'),
    title: input.title,
    type: input.type,
    campaign: input.campaign,
    creative: input.creative ?? '',
    scope: input.scope,
    ...targets,
    startDate: input.startDate,
    endDate: input.endDate,
    budget: input.budget,
    createdBy: by.name,
  });
  await audit(by, 'ad_create', 'StallAd', String(ad._id), { code: ad.code, title: ad.title, scope: ad.scope, window: `${ad.startDate} → ${ad.endDate}` });
  return ad;
}

export async function updateAd(id: string, input: In<typeof updateAdSchema>, by: Actor) {
  const ad = await loadAd(id);
  assertFresh(ad, input.updatedAt);
  const today = todayIst();
  const status = adStatus(ad, today);
  if (status === 'ended') throw AppError.conflict(`${ad.code} has ended — ended campaigns are read-only`, 'AD_ENDED');
  const before = snapshot(ad);

  const start = input.startDate ?? ad.startDate;
  const end = input.endDate ?? ad.endDate;
  if (start > end) throw AppError.badRequest('End date must be on or after the start date');
  if (input.startDate && input.startDate !== ad.startDate) {
    if (status === 'running') throw AppError.conflict('The campaign is already running — its start date can’t change', 'AD_RUNNING');
    if (input.startDate < today) throw AppError.badRequest('Start date can’t be in the past');
  }
  if (input.endDate && input.endDate !== ad.endDate && input.endDate < today) throw AppError.badRequest('End date can’t be in the past');

  const scope = input.scope ?? ad.scope;
  if (input.scope || input.areaIds || input.stallIds) {
    const targets = await normaliseTargets(scope, input.areaIds ?? ad.areaIds.map(String), input.stallIds ?? ad.stallIds.map(String));
    if (scope === 'areas' && !targets.areaIds.length) throw AppError.badRequest('Pick at least one area');
    if (scope === 'stalls' && !targets.stallIds.length) throw AppError.badRequest('Pick at least one stall');
    ad.set({ scope, ...targets });
  }
  for (const k of ['title', 'type', 'campaign', 'creative', 'startDate', 'endDate', 'budget'] as const) {
    if (input[k] !== undefined) ad.set(k, input[k]);
  }
  const changes = diff(before, snapshot(ad), AD_FIELDS);
  if (!changes.length) throw AppError.badRequest('Nothing changed');
  if (ad.state === 'published' && !(await targetStalls(ad)).length) throw AppError.conflict('No open stalls left in this scope', 'AD_NO_STALLS');
  await ad.save();
  await audit(by, 'ad_update', 'StallAd', id, { code: ad.code, status, changes });
  return ad;
}

export async function publishAd(id: string, by: Actor) {
  const ad = await loadAd(id);
  if (ad.state !== 'draft') throw AppError.conflict(`${ad.code} is already ${adStatus(ad)}`, 'NO_CHANGE');
  if (ad.endDate < todayIst()) throw AppError.badRequest('The campaign window has already passed — move the dates first');
  const stalls = await targetStalls(ad);
  if (!stalls.length) throw AppError.conflict('No open stalls in this scope', 'AD_NO_STALLS');
  ad.set({ state: 'published', publishedAt: new Date(), publishedBy: by.name });
  await ad.save();

  const managerIds = [...new Set(stalls.map((s) => s.managerUserId).filter(Boolean).map(String))];
  if (managerIds.length) {
    const managers = await AdminDirectoryUser.find({ _id: { $in: managerIds }, status: 'active' }).select('email').lean<{ email?: string }[]>();
    for (const m of managers) {
      notify(m.email, `New campaign at your stall: ${ad.title}`, `${ad.title} (${ad.type}, campaign "${ad.campaign}") runs ${ad.startDate} to ${ad.endDate}.${ad.creative ? `\nCreative: ${ad.creative}` : ''}\nPublished by ${by.name}.`);
    }
  }
  await audit(by, 'ad_publish', 'StallAd', id, { code: ad.code, stalls: stalls.length, changes: [{ field: 'state', from: 'draft', to: 'published' }] });
  return { ad, stalls: stalls.length, notified: managerIds.length };
}

export async function endAd(id: string, input: In<typeof endAdSchema>, by: Actor) {
  const ad = await loadAd(id);
  const status = adStatus(ad);
  if (status !== 'running' && status !== 'scheduled') throw AppError.conflict(`Only running or scheduled campaigns can be ended (${ad.code} is ${status})`, 'NO_CHANGE');
  ad.set({ state: 'ended', endedAt: new Date(), endReason: input.reason });
  await ad.save();
  await audit(by, 'ad_end', 'StallAd', id, { code: ad.code, reason: input.reason, note: input.note, changes: [{ field: 'status', from: status, to: 'ended' }] }, 'warning');
  return ad;
}

export async function deleteAd(id: string, by: Actor) {
  const ad = await loadAd(id);
  const status = adStatus(ad);
  if (status === 'running') throw AppError.conflict(`${ad.code} is running — end the campaign before deleting it`, 'AD_RUNNING');
  await ad.deleteOne();
  await audit(by, 'ad_delete', 'StallAd', id, { code: ad.code, title: ad.title, status, window: `${ad.startDate} → ${ad.endDate}` }, 'warning');
  return { id };
}
