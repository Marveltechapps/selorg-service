import mongoose from 'mongoose';
import { Product } from '../products/products.model';
import { HHDItem, IHHDItem } from './hhd.models';

type CatalogProduct = {
  _id: unknown;
  sku?: string;
  name?: string;
  upcEan?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
  images?: string[];
  mrp?: number;
  size?: string;
  pickLocation?: { aisle?: string; rack?: string; shelf?: string; bin?: string };
};

export type CatalogPickLine = {
  itemCode: string;
  sku: string;
  barcode: string;
  imageUrl: string;
  name: string;
  quantity: number;
  location: string;
  packSize: string;
  mrp?: number;
  status: string;
  scannedQuantity: number;
};

function productImage(product?: Partial<CatalogProduct> | null): string {
  if (!product) return '';
  return String(product.imageUrl || product.thumbnailUrl || (product.images && product.images[0]) || '').trim();
}

function productBin(product: CatalogProduct): string {
  const loc = product.pickLocation;
  if (!loc) return '';
  return [loc.aisle, loc.rack, loc.shelf, loc.bin]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' · ');
}

async function loadCatalog(keys: string[]): Promise<CatalogProduct[]> {
  const unique = Array.from(new Set(keys.map((k) => String(k || '').trim()).filter(Boolean)));
  if (!unique.length) return [];
  const objectIds = unique.filter((id) => mongoose.isValidObjectId(id));
  const or: Record<string, unknown>[] = [{ sku: { $in: unique } }, { upcEan: { $in: unique } }];
  if (objectIds.length) or.push({ _id: { $in: objectIds } });
  return Product.find({ $or: or })
    .select('_id sku name upcEan imageUrl thumbnailUrl images mrp size pickLocation')
    .lean() as Promise<CatalogProduct[]>;
}

function matchProduct(products: CatalogProduct[], ...keys: string[]): CatalogProduct | undefined {
  const wanted = new Set(keys.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
  if (!wanted.size) return undefined;
  return products.find((product) => {
    const aliases = [String(product._id), product.sku, product.upcEan]
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean);
    return aliases.some((alias) => wanted.has(alias));
  });
}

export async function catalogLinesForOrderItems(
  items: Array<Record<string, unknown>>,
): Promise<CatalogPickLine[]> {
  const productIds = items.map((item) => String(item.productId || '')).filter(Boolean);
  const products = await loadCatalog(productIds);

  return items.map((item) => {
    const productId = String(item.productId || '');
    const product = matchProduct(products, productId);
    const sku = String(product?.sku || '').trim();
    const barcode = String(product?.upcEan || '').trim();
    const name = String(item.productName || product?.name || 'Item');
    return {
      itemCode: barcode || sku || productId || name,
      sku,
      barcode,
      imageUrl: String(item.image || productImage(product) || ''),
      name,
      quantity: Math.max(1, Number(item.quantity) || 1),
      location: product ? productBin(product) : '',
      packSize: String(item.variantSize || product?.size || ''),
      mrp: item.price != null ? Number(item.price) : product?.mrp != null ? Number(product.mrp) : undefined,
      status: 'pending',
      scannedQuantity: 0,
    };
  });
}

/** Fill barcode, image, bin, and SKU on tickets created before catalog details were stored. */
export async function hydrateHhdItems(items: IHHDItem[]): Promise<void> {
  const pending = items.filter((item) => !item.barcode || !item.imageUrl || !item.location || !item.sku);
  if (!pending.length) return;

  const keys = pending.flatMap((item) => [item.itemCode, item.sku, item.barcode].filter(Boolean) as string[]);
  const products = await loadCatalog(keys);

  for (const item of pending) {
    const product = matchProduct(products, item.itemCode, item.sku || '', item.barcode || '');
    if (!product) continue;
    const barcode = String(product.upcEan || '').trim();
    const sku = String(product.sku || '').trim();
    const image = productImage(product);
    const bin = productBin(product);
    let dirty = false;
    if (!item.barcode && barcode) {
      item.barcode = barcode;
      dirty = true;
    }
    if (!item.sku && sku) {
      item.sku = sku;
      dirty = true;
    }
    if (!item.imageUrl && image) {
      item.imageUrl = image;
      dirty = true;
    }
    if (!item.location && bin) {
      item.location = bin;
      dirty = true;
    }
    if (!item.packSize && product.size) {
      item.packSize = String(product.size);
      dirty = true;
    }
    if ((item.mrp == null || Number.isNaN(Number(item.mrp))) && product.mrp != null) {
      item.mrp = Number(product.mrp);
      dirty = true;
    }
    if (dirty) await item.save();
  }
}

export async function hydrateHhdItemsForOrder(orderId: string): Promise<IHHDItem[]> {
  const items = await HHDItem.find({ orderId }).sort({ createdAt: 1 });
  await hydrateHhdItems(items);
  return items;
}
