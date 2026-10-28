import { z } from 'zod';

/** Fields an admin may set. Counters, ratings, and soft-delete are server-owned. */
export const PRODUCT_WRITE_KEYS = [
  'name', 'sku', 'classification', 'tag', 'subClassification', 'hierarchyCode',
  'description', 'images', 'imageUrl', 'thumbnailUrl', 'cardImageUrl', 'additionalImages',
  'price', 'mrp', 'baseCost', 'originalPrice', 'costPrice', 'hsnCode', 'taxPercent', 'gstRate',
  'discount', 'quantity', 'size', 'uom', 'stockQuantity', 'stock', 'lowStockThreshold',
  'maxOrderLimit', 'minOrderQty', 'orderLimitType', 'orderRestrictionType',
  'brand', 'brandCode', 'vendorCode', 'mfgSkuCode', 'countryOfOrigin',
  'categoryId', 'subcategoryId', 'status', 'featured', 'isPurchasable', 'isSaleable', 'isStocked',
  'variants', 'qcRequired', 'backOrderAllowed', 'backOrderQty', 'serialTracking', 'stackable',
  'hazardous', 'poisonous', 'cleanFood', 'skuRotation', 'rotateBy', 'thresholdAlertRequired',
  'thresholdQty', 'shelfLife', 'meta', 'relatedProductIds', 'highlights', 'deliveryInfo',
  'storeLinks', 'sortOrder', 'udf', 'budf8', 'attributes', 'associatedClientName',
  'styleAttributes', 'style', 'skuSource', 'colour', 'material', 'upcEan', 'taxCategory',
  'dimensions', 'washAndCare', 'shippingAndReturns', 'lottableValidation', 'recvValidationCode',
  'pickingInstructions', 'shippingInstructions', 'shippingCharges', 'handlingCharges',
  'isArsApplicable', 'followStyle', 'arsCalculationMethod', 'fixedStock', 'modelStock',
  'imageDescriptions', 'isUniqueBarcode', 'taxBreakup', 'similarProducts', 'pickLocation',
  'additionalImportedFields', 'tags', 'searchKeywords', 'searchKeywordsNormalized', 'isActive', 'order',
  'warehouseStock', 'warehouseIds', 'aisle', 'rack', 'shelf', 'bin',
  'priority', 'skuClassification', 'skuSubClassification', 'primaryVendor', 'primaryUpcEan',
  'weightKg', 'heightCm', 'lengthCm', 'widthCm', 'cube', 'about', 'nutrition', 'originOfPlace',
  'healthBenefits', 'shippingReturns', 'receivingValidationCode', 'minQtyPerOrder', 'maxQtyPerOrder',
  'maxWeightPerOrder', 'cartLimitPerOrder', 'maxOrderValue', 'maxCartQty', 'maxCartWeight',
  'allowMixedPack', 'restrictionType', 'barcode',
] as const;

const ALLOWED = new Set<string>(PRODUCT_WRITE_KEYS);

export function pickProductWrite(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (ALLOWED.has(key)) out[key] = value;
  }
  return out;
}

function productWriteSchema(mode: 'create' | 'update') {
  return z.unknown().superRefine((value, ctx) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      ctx.addIssue({ code: 'custom', message: 'Expected an object' });
      return;
    }
    if (mode === 'create') {
      const record = value as Record<string, unknown>;
      if (!String(record.sku ?? '').trim()) ctx.addIssue({ code: 'custom', message: 'sku is required', path: ['sku'] });
      if (!String(record.name ?? '').trim()) ctx.addIssue({ code: 'custom', message: 'name is required', path: ['name'] });
    }
  }).transform((value) => pickProductWrite((value && typeof value === 'object' ? value : {}) as Record<string, unknown>));
}

export const createProductSchema = productWriteSchema('create');
export const updateProductSchema = productWriteSchema('update');
