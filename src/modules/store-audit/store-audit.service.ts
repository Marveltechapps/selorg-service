import mongoose from 'mongoose';
import { startOfIstMonth } from '../../utils/istDate';
import { AppError } from '../../utils/AppError';
import { DarkStore } from '../store/dark-store.model';
import { StoreInventory } from '../products/store-inventory.model';
import { Product } from '../products/products.model';
import { StoreAudit, type IStoreAudit, type IStoreAuditItem } from './store-audit.model';
import type { ListStoreAuditsQuery, SaveStoreAuditCountsInput, StartStoreAuditInput } from './store-audit.validation';

type LeanAudit = Omit<IStoreAudit, keyof mongoose.Document> & { _id: mongoose.Types.ObjectId };

export interface AuditLineSummary {
  skus: number;
  counted: number;
  discrepancies: number;
  netVariance: number;
}

export function summarise(items: IStoreAuditItem[]): AuditLineSummary {
  let counted = 0;
  let discrepancies = 0;
  let netVariance = 0;
  for (const item of items) {
    if (item.countedQty === null || item.countedQty === undefined) continue;
    counted += 1;
    const variance = item.countedQty - item.systemQty;
    if (variance !== 0) discrepancies += 1;
    netVariance += variance;
  }
  return { skus: items.length, counted, discrepancies, netVariance };
}

function newAuditId(storeCode: string): string {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const code = storeCode.toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return `AUD-${code}-${ymd}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/** `scopeIds` is the caller's dark store ids, or null for a global caller. */
export async function listAudits(query: ListStoreAuditsQuery, scopeIds: mongoose.Types.ObjectId[] | null) {
  const base: Record<string, unknown> = {};
  if (scopeIds) base.darkStoreId = { $in: scopeIds };
  if (query.darkStoreId) base.darkStoreId = new mongoose.Types.ObjectId(query.darkStoreId);
  const filter = query.status ? { ...base, status: query.status } : base;

  const monthStart = startOfIstMonth();

  const [audits, total, inProgress, submittedThisMonth] = await Promise.all([
    StoreAudit.find(filter)
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean<LeanAudit[]>(),
    StoreAudit.countDocuments(filter),
    StoreAudit.countDocuments({ ...base, status: 'in_progress' }),
    StoreAudit.find({ ...base, status: 'submitted', submittedAt: { $gte: monthStart } })
      .select('items')
      .lean<Pick<LeanAudit, 'items'>[]>(),
  ]);

  let skusAudited = 0;
  let discrepancies = 0;
  for (const audit of submittedThisMonth) {
    const s = summarise(audit.items);
    skusAudited += s.skus;
    discrepancies += s.discrepancies;
  }

  return {
    items: audits.map((a) => ({ ...a, summary: summarise(a.items) })),
    total,
    page: query.page,
    limit: query.limit,
    kpis: {
      inProgress,
      submittedThisMonth: submittedThisMonth.length,
      skusAudited,
      discrepancies,
      accuracyPct: skusAudited ? Math.round(((skusAudited - discrepancies) / skusAudited) * 1000) / 10 : null,
    },
  };
}

export async function getAudit(auditId: string): Promise<LeanAudit> {
  const audit = await StoreAudit.findOne({ auditId }).lean<LeanAudit>();
  if (!audit) throw AppError.notFound('Audit');
  return audit;
}

export async function startAudit(input: StartStoreAuditInput, actor: string): Promise<LeanAudit> {
  const store = await DarkStore.findById(input.darkStoreId).select('_id name code').lean<{ _id: mongoose.Types.ObjectId; name: string; code: string }>();
  if (!store) throw AppError.notFound('Dark store');

  const open = await StoreAudit.findOne({ darkStoreId: store._id, status: 'in_progress' }).select('auditId').lean<{ auditId: string }>();
  if (open) throw AppError.conflict(`${store.code} already has audit ${open.auditId} in progress. Submit or cancel it first.`);

  const invFilter: Record<string, unknown> = { storeId: store._id };
  if (input.scope === 'selected') {
    invFilter.productId = { $in: (input.productIds ?? []).map((id) => new mongoose.Types.ObjectId(id)) };
  }
  const inventory = await StoreInventory.find(invFilter).select('_id productId quantity').lean();
  if (inventory.length === 0) {
    throw AppError.badRequest(
      input.scope === 'selected'
        ? 'None of the selected products are stocked at this store'
        : `${store.code} has no products to audit yet`,
    );
  }

  const products = await Product.find({ _id: { $in: inventory.map((i) => i.productId) } }).select('name sku').lean();
  const productById = new Map(products.map((p) => [String(p._id), p as { name?: string; sku?: string }]));

  const items: IStoreAuditItem[] = inventory
    .map((inv) => {
      const product = productById.get(String(inv.productId));
      return {
        inventoryId: inv._id as mongoose.Types.ObjectId,
        productId: inv.productId,
        name: product?.name ?? '',
        sku: product?.sku ?? '',
        systemQty: Math.max(0, Number(inv.quantity) || 0),
        countedQty: null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  try {
    const audit = await StoreAudit.create({
      auditId: newAuditId(store.code),
      darkStoreId: store._id,
      storeCode: store.code,
      storeName: store.name,
      scope: input.scope,
      notes: input.notes || undefined,
      status: 'in_progress',
      items,
      startedBy: actor,
    });
    return audit.toObject() as LeanAudit;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw AppError.conflict(`${store.code} already has an audit in progress. Submit or cancel it first.`);
    }
    throw err;
  }
}

export async function saveCounts(auditId: string, input: SaveStoreAuditCountsInput): Promise<LeanAudit> {
  const audit = await getAudit(auditId);
  if (audit.status !== 'in_progress') throw AppError.conflict(`This audit is ${audit.status.replace('_', ' ')} and can no longer be edited`);

  const counts = new Map(input.items.map((i) => [i.productId, i.countedQty]));
  const unknown = [...counts.keys()].find((id) => !audit.items.some((item) => String(item.productId) === id));
  if (unknown) throw AppError.badRequest('One of the products is not part of this audit');

  const items = audit.items.map((item) => {
    const key = String(item.productId);
    return counts.has(key) ? { ...item, countedQty: counts.get(key) ?? null } : item;
  });
  const updated = await StoreAudit.findOneAndUpdate(
    { _id: audit._id, status: 'in_progress' },
    { $set: { items } },
    { new: true, runValidators: true },
  ).lean<LeanAudit>();
  if (!updated) throw AppError.conflict('This audit was submitted or cancelled while you were counting. Reload to see it.');
  return updated;
}

export async function submitAudit(auditId: string, actor: string): Promise<{ audit: LeanAudit; shortfalls: string[] }> {
  const audit = await getAudit(auditId);
  if (audit.status !== 'in_progress') throw AppError.conflict(`This audit is already ${audit.status.replace('_', ' ')}`);
  const uncounted = audit.items.filter((i) => i.countedQty === null || i.countedQty === undefined);
  if (uncounted.length) {
    throw AppError.badRequest(`${uncounted.length} product${uncounted.length === 1 ? ' is' : 's are'} not counted yet. Enter a count (0 if none) for every line.`);
  }

  const session = await mongoose.startSession();
  const shortfalls: string[] = [];
  try {
    let result: LeanAudit | null = null;
    await session.withTransaction(async () => {
      shortfalls.length = 0;
      const claimed = await StoreAudit.updateOne(
        { _id: audit._id, status: 'in_progress' },
        { $set: { status: 'submitted', submittedBy: actor, submittedAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) throw AppError.conflict('This audit was already submitted');

      const items: IStoreAuditItem[] = [];
      for (const item of audit.items) {
        const variance = Number(item.countedQty) - item.systemQty;
        const inv = variance === 0
          ? await StoreInventory.findById(item.inventoryId).select('quantity reservedQty').session(session).lean()
          : await StoreInventory.findOneAndUpdate(
              { _id: item.inventoryId },
              [{ $set: { quantity: { $max: [0, { $add: ['$quantity', variance] }] } } }],
              { new: true, session },
            ).select('quantity reservedQty').lean();
        const finalQty = inv ? Number(inv.quantity) : 0;
        if (inv && finalQty < Number(inv.reservedQty || 0)) {
          shortfalls.push(`${item.sku || item.name}: ${finalQty} on hand, ${inv.reservedQty} reserved by open orders`);
        }
        items.push({ ...item, finalQty });
      }

      result = await StoreAudit.findOneAndUpdate({ _id: audit._id }, { $set: { items } }, { new: true, session }).lean<LeanAudit>();
    });
    if (!result) throw AppError.notFound('Audit');
    return { audit: result, shortfalls };
  } finally {
    await session.endSession();
  }
}

export async function cancelAudit(auditId: string, actor: string, reason: string): Promise<LeanAudit> {
  const updated = await StoreAudit.findOneAndUpdate(
    { auditId, status: 'in_progress' },
    { $set: { status: 'cancelled', cancelledBy: actor, cancelReason: reason } },
    { new: true },
  ).lean<LeanAudit>();
  if (!updated) {
    const existing = await getAudit(auditId);
    throw AppError.conflict(`This audit is already ${existing.status.replace('_', ' ')}`);
  }
  return updated;
}
