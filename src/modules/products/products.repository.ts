import type { PipelineStage } from 'mongoose';
import { Product } from './products.model';

const DETAIL_EXCLUDE = {
  baseCost: 0,
  vendorCode: 0,
  mfgSkuCode: 0,
  hsnCode: 0,
  backOrderAllowed: 0,
  backOrderQty: 0,
  serialTracking: 0,
  stackable: 0,
  hazardous: 0,
  poisonous: 0,
  udf: 0,
  // Keep `meta` for product detail (Origin/Health copy in meta.title/description).
  storeLinks: 0,
  thresholdQty: 0,
};

const RELATED_EXCLUDE = { baseCost: 0, vendorCode: 0, mfgSkuCode: 0, hsnCode: 0, udf: 0, meta: 0 };

export function findProductDetailById(id: string) {
  return Product.findOne({
    _id: id,
    isActive: { $ne: false },
    status: { $nin: ['inactive', 'draft'] },
  })
    .select(DETAIL_EXCLUDE)
    .lean();
}

export function findSiblingsByHierarchyCode(hierarchyCode: string) {
  return Product.find({ hierarchyCode, isActive: true, isSaleable: true }).select(RELATED_EXCLUDE).lean();
}

export function findBySkus(skus: string[]) {
  return Product.find({ sku: { $in: skus }, isActive: true, isSaleable: true, classification: 'Style' }).select(RELATED_EXCLUDE).limit(64).lean();
}

export function findByIds(ids: unknown[]) {
  return Product.find({ _id: { $in: ids }, isActive: true, isSaleable: true, classification: 'Style' }).select(RELATED_EXCLUDE).limit(32).lean();
}

export function findRelatedByHierarchyCode(hierarchyCode: string, excludeId: unknown) {
  return Product.find({ hierarchyCode, _id: { $ne: excludeId }, isActive: true, isSaleable: true }).select(RELATED_EXCLUDE).limit(32).lean();
}

const SEARCH_SELECT = {
  name: 1,
  sku: 1,
  price: 1,
  mrp: 1,
  originalPrice: 1,
  imageUrl: 1,
  thumbnailUrl: 1,
  cardImageUrl: 1,
  images: 1,
  size: 1,
  quantity: 1,
  stock: 1,
  stockQuantity: 1,
  fixedStock: 1,
  isSaleable: 1,
  isActive: 1,
  hierarchyCode: 1,
  variants: 1,
  maxOrderLimit: 1,
  tag: 1,
  discount: 1,
  brand: 1,
  categoryId: 1,
  cleanFood: 1,
};

/** Prefer text index for multi-char word queries; keep regex for short/prefix substring matches (e.g. q=ri). */
function canUseTextSearch(query: string): boolean {
  const q = query.trim();
  if (q.length < 3) return false;
  // Avoid $text for queries that need substring/prefix matching or special regex semantics.
  return /^[\w\s\-'.&]+$/u.test(q);
}

function buildRegexOr(query: string): Record<string, unknown>[] {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escaped, 'i');
  // Narrowed to indexed / high-signal fields (Phase 8: broad description/meta $or was expensive).
  return [
    { searchKeywordsNormalized: { $regex: regex } },
    { searchKeywords: { $elemMatch: { $regex: regex } } },
    { name: { $regex: regex } },
    { brand: { $regex: regex } },
    { sku: { $regex: regex } },
    { tag: { $regex: regex } },
  ];
}

/**
 * Single aggregation round-trip: $facet returns page + total together.
 * Uses product_text_search index when safe; otherwise narrowed $regex $or.
 */
async function runSearchPipeline(
  match: Record<string, unknown>,
  useText: boolean,
  skip: number,
  limit: number,
) {
  const dataStages: PipelineStage.FacetPipelineStage[] = [];
  if (useText) {
    dataStages.push({ $addFields: { score: { $meta: 'textScore' } } });
    dataStages.push({ $sort: { score: { $meta: 'textScore' } } });
  }
  dataStages.push({ $project: SEARCH_SELECT });
  dataStages.push({ $skip: skip });
  dataStages.push({ $limit: limit });

  const pipeline: PipelineStage[] = [
    { $match: match },
    {
      $facet: {
        data: dataStages,
        meta: [{ $count: 'total' }],
      },
    },
  ];

  const [row] = await Product.aggregate(pipeline).allowDiskUse(false);
  const rawProducts = (row?.data || []) as unknown[];
  const total = Number(row?.meta?.[0]?.total || 0);
  return { rawProducts, total };
}

export async function searchProducts(query: string, filter: Record<string, unknown>, skip: number, limit: number) {
  const trimmed = String(query || '').trim();
  const useText = canUseTextSearch(trimmed);

  try {
    return await runSearchPipeline(
      useText ? { ...filter, $text: { $search: trimmed } } : { ...filter, $or: buildRegexOr(trimmed) },
      useText,
      skip,
      limit,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!useText || !/text index required/i.test(message)) throw err;
    return runSearchPipeline({ ...filter, $or: buildRegexOr(trimmed) }, false, skip, limit);
  }
}

export async function searchSuggestions(query: string, limit = 5) {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped}`, 'i');
  return Product.find({
    isActive: true,
    isSaleable: true,
    classification: 'Style',
    status: { $nin: ['inactive', 'draft'] },
    $or: [
      { name: { $regex: regex } },
      { searchKeywords: { $elemMatch: { $regex: regex } } },
    ],
  }).select({ name: 1, imageUrl: 1, thumbnailUrl: 1, price: 1 }).limit(limit).lean();
}
