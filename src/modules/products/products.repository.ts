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
  return Product.findById(id).select(DETAIL_EXCLUDE).lean();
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
