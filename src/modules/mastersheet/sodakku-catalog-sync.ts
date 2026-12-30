/**
 * Makes the live Sodakku catalog match the uploaded master sheet.
 * The import only creates and updates rows, so anything dropped from the sheet stayed on sale.
 * Selorg uploads never call this.
 */
import { Category } from '../categories/categories.model';
import { isMetaRow } from '../products/products.admin.controller';
import { Product } from '../products/products.model';

type SheetRow = Record<string, unknown>;

/** A sheet covering less than this share of the live catalog is treated as partial. */
export const MIN_SHEET_COVERAGE = 0.5;

export interface CatalogSyncResult {
  productsRemoved: number;
  productsRestored: number;
  categoriesRemoved: number;
  warnings: string[];
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function categoryKey(name: unknown): string {
  return text(name).toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

export function sheetSkuCodes(rows: SheetRow[]): string[] {
  const codes = rows.map((row) => text(row['SKU Code'])).filter((sku) => !isMetaRow(sku));
  return [...new Set(codes)];
}

/** Rows with no usable Sale Price. The import stores those as 0, so they would sell for free. */
export function unpricedSkuCodes(rows: SheetRow[]): string[] {
  return sheetSkuCodes(rows.filter((row) => !(Number(row['Sale Price']) > 0)));
}

export function sheetCategoryKeys(rows: SheetRow[]): Set<string> {
  return new Set(rows.flatMap((row) => [categoryKey(row['Category']), categoryKey(row['Sub Category'])]).filter(Boolean));
}

/** True when the sheet looks like a full catalog rather than a handful of edited rows. */
export function coversLiveCatalog(liveSkus: string[], sheetSkus: string[]): boolean {
  if (!sheetSkus.length) return false;
  const inSheet = new Set(sheetSkus);
  const kept = liveSkus.filter((sku) => inSheet.has(sku)).length;
  return kept >= liveSkus.length * MIN_SHEET_COVERAGE;
}

export async function syncSodakkuCatalogToSheet(skuRows: SheetRow[], categoryRows: SheetRow[]): Promise<CatalogSyncResult> {
  const result: CatalogSyncResult = { productsRemoved: 0, productsRestored: 0, categoriesRemoved: 0, warnings: [] };
  const unpriced = new Set(unpricedSkuCodes(skuRows));
  const sheetSkus = sheetSkuCodes(skuRows).filter((sku) => !unpriced.has(sku));

  if (unpriced.size) {
    await Product.updateMany(
      { isActive: true, sku: { $in: [...unpriced] } },
      { $set: { isActive: false, status: 'inactive', delistedByMastersheet: true } },
    );
    result.warnings.push(`${unpriced.size} products have no Sale Price and were hidden: ${[...unpriced].join(', ')}`);
  }

  // Only products a previous sheet hid come back. One an admin switched off stays off.
  const restored = await Product.updateMany(
    { sku: { $in: sheetSkus }, delistedByMastersheet: true },
    { $set: { isActive: true, status: 'active' }, $unset: { delistedByMastersheet: '' } },
  );
  result.productsRestored = restored.modifiedCount;

  const live = await Product.find({ isActive: true }).select('sku').lean();
  if (!coversLiveCatalog(live.map((product) => text(product.sku)), sheetSkus)) {
    result.warnings.push(`Products missing from the sheet were kept: it lists ${sheetSkus.length} SKUs, which covers less than half of the ${live.length} live products.`);
    return result;
  }

  const removed = await Product.updateMany(
    { isActive: true, sku: { $nin: sheetSkus } },
    { $set: { isActive: false, status: 'inactive', delistedByMastersheet: true } },
  );
  result.productsRemoved = removed.modifiedCount;

  const keys = sheetCategoryKeys(categoryRows);
  if (keys.size) {
    const categories = await Category.find({ isActive: true }).select('_id name').lean();
    const stale = categories.filter((category) => !keys.has(categoryKey(category.name))).map((category) => category._id);
    if (stale.length) {
      const hidden = await Category.updateMany({ _id: { $in: stale } }, { $set: { isActive: false } });
      result.categoriesRemoved = hidden.modifiedCount;
    }
  }
  return result;
}
