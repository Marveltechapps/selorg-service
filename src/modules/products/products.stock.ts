import mongoose from 'mongoose';
import { getBrandId } from '../../config/brand';
import { StoreInventory } from './store-inventory.model';

/** Sellable qty used for Sodakku catalog rows that have never been given a store inventory record. */
export const SODAKKU_UNPROVISIONED_STOCK = 99;

interface ProductStockFields {
  _id?: unknown;
  id?: unknown;
  catalogStockQuantity?: unknown;
  stockQuantity?: unknown;
  stock?: unknown;
  fixedStock?: unknown;
  storeStock?: unknown;
  availableStock?: unknown;
  isActive?: boolean;
  status?: string;
  isSaleable?: boolean;
  isPurchasable?: boolean;
  maxOrderLimit?: unknown;
}

/** Catalog Fixed Stock (`stockQuantity`/`stock`/`fixedStock`) from the master sheet — often 0, not the operational sellable qty. */
export function resolveCatalogStock(product?: ProductStockFields | null): number {
  if (!product || typeof product !== 'object') return 0;
  const candidates = [product.catalogStockQuantity, product.stockQuantity, product.stock, product.fixedStock];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return 0;
}

export function sellableFromInventoryRow(row: { isAvailable?: boolean; quantity?: number; reservedQty?: number } | null): number {
  if (!row || row.isAvailable === false) return 0;
  const qty = Number(row.quantity) || 0;
  const reserved = Number(row.reservedQty) || 0;
  return Math.max(0, Math.floor(qty - reserved));
}

/**
 * In-flight coalescing for identical StoreInventory lookups (Phase 28).
 * Under K6 search `q=to` with a warm catalog cache, hundreds of concurrent requests hit the
 * same product-id set; without single-flight each request checks out a primary connection
 * for the same find. Maps are cloned on return so callers cannot mutate shared state.
 */
const inflightSellableQty = new Map<string, Promise<Map<string, number>>>();
/** Short browse TTL only. Checkout still uses atomic reserveInventoryForOrder. */
const SELLABLE_QTY_TTL_MS = Math.min(5_000, Math.max(0, Number(process.env.STOCK_ATTACH_TTL_MS) || 1_500));
const sellableQtyCache = new Map<string, { expiresAt: number; map: Map<string, number>; present: Set<string> }>();
/** Bumped by bulk stock load so an in-flight lookup cannot repopulate a stale map. */
let sellableQtyEpoch = 0;

/** Drop process-local sellable stock. Call after any StoreInventory write that customers read. */
export function clearSellableStockCache(): void {
  sellableQtyEpoch += 1;
  sellableQtyCache.clear();
}

function sellableQtyFlightKey(ids: mongoose.Types.ObjectId[], storeId: string | null): string {
  const sorted = ids.map((id) => String(id)).sort();
  return `${storeId || '*'}|${sorted.join(',')}`;
}

type StoreInventorySnapshot = { qty: Map<string, number>; present: Set<string> };

async function loadStoreSellableQtyMap(
  ids: mongoose.Types.ObjectId[],
  storeId: string | null,
): Promise<StoreInventorySnapshot> {
  const map = new Map<string, number>();
  const present = new Set<string>();
  // Phase 29: match on indexed identity fields only (productId / storeId+productId).
  // Availability and quantity are applied in JS via sellableFromInventoryRow so the planner
  // can use productId indexes instead of COLLSCAN / storeId+isAvailable fan-out.
  // Semantics unchanged: isAvailable===false or qty-reserved<=0 still excluded from the map.
  const filter: Record<string, unknown> = { productId: { $in: ids } };
  if (storeId && mongoose.Types.ObjectId.isValid(String(storeId))) {
    filter.storeId = new mongoose.Types.ObjectId(String(storeId));
  }

  const rows = await StoreInventory.find(filter).select('productId quantity reservedQty isAvailable storeId').lean();

  for (const row of rows) {
    const key = String(row.productId);
    present.add(key);
    const sellable = sellableFromInventoryRow(row);
    if (sellable <= 0) continue;
    if (storeId) {
      map.set(key, sellable);
    } else {
      map.set(key, Math.max(map.get(key) || 0, sellable));
    }
  }
  return { qty: map, present };
}

/**
 * Operational sellable stock from dark-store StoreInventory. When storeId is omitted, uses
 * the best available qty across stores.
 */
export async function getStoreSellableQtyMap(productIds: unknown[], storeId: string | null = null): Promise<Map<string, number>> {
  const ids = toProductObjectIds(productIds);
  if (ids.length === 0) return new Map();

  const snapshot = await getStoreInventorySnapshot(ids, storeId);
  return snapshot.qty;
}

function toProductObjectIds(productIds: unknown[]): mongoose.Types.ObjectId[] {
  return [
    ...new Set(
      (productIds || [])
        .map((id) => {
          const s = String(id || '').trim();
          return s && mongoose.Types.ObjectId.isValid(s) ? new mongoose.Types.ObjectId(s) : null;
        })
        .filter((v): v is mongoose.Types.ObjectId => v !== null),
    ),
  ];
}

async function getStoreInventorySnapshot(
  ids: mongoose.Types.ObjectId[],
  storeId: string | null,
): Promise<StoreInventorySnapshot> {
  const flightKey = sellableQtyFlightKey(ids, storeId);
  if (SELLABLE_QTY_TTL_MS > 0) {
    const hit = sellableQtyCache.get(flightKey);
    if (hit && hit.expiresAt > Date.now()) {
      return { qty: new Map(hit.map), present: new Set(hit.present) };
    }
  }
  let pending = inflightSellableQty.get(flightKey);
  if (!pending) {
    const epoch = sellableQtyEpoch;
    pending = loadStoreSellableQtyMap(ids, storeId)
      .then((snapshot) => {
        if (epoch === sellableQtyEpoch && SELLABLE_QTY_TTL_MS > 0) {
          sellableQtyCache.set(flightKey, {
            expiresAt: Date.now() + SELLABLE_QTY_TTL_MS,
            map: snapshot.qty,
            present: snapshot.present,
          });
          if (sellableQtyCache.size > 2_000) {
            const now = Date.now();
            for (const [k, v] of sellableQtyCache) {
              if (v.expiresAt <= now) sellableQtyCache.delete(k);
            }
          }
        }
        return snapshot.qty;
      })
      .finally(() => {
        inflightSellableQty.delete(flightKey);
      });
    inflightSellableQty.set(flightKey, pending);
  }
  await pending;
  const cached = sellableQtyCache.get(flightKey);
  if (cached) return { qty: new Map(cached.map), present: new Set(cached.present) };
  return loadStoreSellableQtyMap(ids, storeId);
}

/** Live sellable units = max(catalog Fixed Stock, store inventory) — store inventory is the operational source of truth. */
export function resolveAvailableStock(product?: ProductStockFields | null, storeQty: number | null = null): number {
  const catalog = resolveCatalogStock(product);
  const fromStore =
    storeQty != null && Number.isFinite(Number(storeQty))
      ? Math.max(0, Math.floor(Number(storeQty)))
      : Number.isFinite(Number(product?.storeStock))
        ? Math.max(0, Math.floor(Number(product?.storeStock)))
        : Number.isFinite(Number(product?.availableStock))
          ? Math.max(0, Math.floor(Number(product?.availableStock)))
          : 0;
  return Math.max(catalog, fromStore);
}

export function isProductPurchasable(product?: ProductStockFields | null, storeQty: number | null = null): boolean {
  if (!product) return false;
  if (product.isActive === false) return false;
  if (product.status === 'inactive' || product.status === 'draft') return false;
  // isSaleable gates listing; live stock comes from StoreInventory/stockQuantity. Catalog
  // isPurchasable is ignored — it's often false while dark-store inventory exists.
  if (product.isSaleable === false) return false;
  return resolveAvailableStock(product, storeQty) > 0;
}

/**
 * Attaches live sellable stock onto product docs for customer APIs. Sets stock/stockQuantity
 * to the live sellable qty (clients read those fields directly), keeps catalogStockQuantity/
 * storeStock for debugging transparency.
 */
export async function attachLiveSellableStock<T extends ProductStockFields>(
  products: T[],
  options: { storeId?: string | null; inventoryOnly?: boolean } = {},
): Promise<Array<T & { catalogStockQuantity: number; storeStock: number; availableStock: number; stockQuantity: number; stock: number }>> {
  const list = Array.isArray(products) ? products : [];
  if (list.length === 0) return list as never;
  const storeId =
    options.storeId && mongoose.Types.ObjectId.isValid(String(options.storeId)) ? String(options.storeId) : null;
  // A known serving store must match checkout: sellable units at that store only.
  // Catalog Fixed Stock and other dark stores must not show an item as in stock.
  const inventoryOnly = options.inventoryOnly === true || Boolean(storeId);
  const ids = toProductObjectIds(list.map((p) => p?._id || p?.id).filter(Boolean));
  const snapshot =
    inventoryOnly && !storeId
      ? { qty: new Map<string, number>(), present: new Set<string>() }
      : await getStoreInventorySnapshot(ids, storeId);
  const sodakkuBrowseFallback = getBrandId() === 'sodakku';

  return list.map((p) => {
    const id = String(p._id || p.id || '');
    const catalog = resolveCatalogStock(p);
    const storeStock = snapshot.qty.get(id) || 0;
    let available = inventoryOnly ? storeStock : Math.max(catalog, storeStock);
    // Mastersheet import creates catalog rows before dark-store inventory exists.
    // Until a StoreInventory row is written, keep Sodakku products shoppable.
    if (sodakkuBrowseFallback && available <= 0 && !snapshot.present.has(id)) {
      available = catalog > 0 ? catalog : SODAKKU_UNPROVISIONED_STOCK;
    }
    return { ...p, catalogStockQuantity: catalog, storeStock, availableStock: available, stockQuantity: available, stock: available };
  });
}

export async function resolveAvailableStockForProduct(product?: ProductStockFields | null, options: { storeId?: string | null } = {}): Promise<number> {
  if (!product) return 0;
  const id = product._id || product.id;
  if (!id) return resolveAvailableStock(product);
  const [withStock] = await attachLiveSellableStock([product], { storeId: options.storeId || null });
  return Number(withStock?.availableStock) || 0;
}

/** Master Sheet MaxOrderLimit — null/missing/<=0 means unlimited. */
export function resolveMaxOrderLimit(product?: ProductStockFields | null): number | null {
  if (!product) return null;
  const raw = product.maxOrderLimit;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

export interface StockCheckResult {
  error?: string;
  maxOrderLimit?: number | null;
  available?: number;
  stock?: number;
  inStock?: boolean;
}

export function assertMaxOrderLimit(product: ProductStockFields | null | undefined, requestedQty: number, existingCartQty = 0, mode: 'set' | 'add' = 'set'): StockCheckResult {
  const max = resolveMaxOrderLimit(product);
  if (max == null) return { maxOrderLimit: null };
  const desired = mode === 'add' ? (Number(existingCartQty) || 0) + (Number(requestedQty) || 0) : Number(requestedQty) || 0;
  if (desired > max) {
    return { error: `Maximum order limit reached. You can order only ${max} units of this product.`, maxOrderLimit: max };
  }
  return { maxOrderLimit: max };
}

/** Synchronous check using an already-resolved storeQty (e.g. from a bulk lookup). */
export function assertStockAllows(product: ProductStockFields | null | undefined, requestedQty: number, existingCartQty = 0, mode: 'set' | 'add' = 'set', storeQty: number | null = null): StockCheckResult {
  if (!product) return { error: 'Product not found' };
  if (product.isActive === false || product.status === 'inactive' || product.status === 'draft') {
    return { error: 'This product is currently unavailable.' };
  }
  if (product.isSaleable === false) {
    return { error: 'This product is currently unavailable.' };
  }
  const limitCheck = assertMaxOrderLimit(product, requestedQty, existingCartQty, mode);
  if (limitCheck.error) return limitCheck;

  const available = resolveAvailableStock(product, storeQty);
  if (available <= 0) return { error: 'This product is currently out of stock.' };
  const desired = mode === 'add' ? (Number(existingCartQty) || 0) + (Number(requestedQty) || 0) : Number(requestedQty) || 0;
  if (desired > available) return { error: `Only ${available} unit(s) available.`, available };
  return { available, stock: available, inStock: true, maxOrderLimit: limitCheck.maxOrderLimit };
}

/**
 * Order placement must use the serving dark store's sellable quantity
 * (`quantity - reservedQty`), not catalog stock and not the best store in the network.
 */
export function assertStoreSellable(product: ProductStockFields | null | undefined, requestedQty: number, existingCartQty = 0, mode: 'set' | 'add' = 'set', storeQty = 0): StockCheckResult {
  if (!product) return { error: 'Product not found' };
  if (product.isActive === false || product.status === 'inactive' || product.status === 'draft') {
    return { error: 'This product is currently unavailable.' };
  }
  if (product.isSaleable === false) {
    return { error: 'This product is currently unavailable.' };
  }
  const limitCheck = assertMaxOrderLimit(product, requestedQty, existingCartQty, mode);
  if (limitCheck.error) return limitCheck;

  const available = Math.max(0, Math.floor(Number(storeQty) || 0));
  if (available <= 0) {
    return { error: 'This product is currently out of stock at the store that delivers to this address.' };
  }
  const desired = mode === 'add' ? (Number(existingCartQty) || 0) + (Number(requestedQty) || 0) : Number(requestedQty) || 0;
  if (desired > available) {
    return { error: `Only ${available} unit(s) available at the store that delivers to this address.`, available };
  }
  return { available, stock: available, inStock: true, maxOrderLimit: limitCheck.maxOrderLimit };
}

/**
 * Sodakku only: write the inventory row that browse and checkout already assume exists,
 * so the atomic reservation has something to reserve against. Existing rows, including
 * rows at zero, are never changed.
 */
export async function provisionMissingStoreInventory(
  lines: Array<{ productId: string; product?: ProductStockFields | null }>,
  storeId: string,
): Promise<void> {
  if (getBrandId() !== 'sodakku' || !mongoose.Types.ObjectId.isValid(storeId)) return;
  const valid = lines.filter((line) => mongoose.Types.ObjectId.isValid(line.productId));
  if (valid.length === 0) return;

  let created = false;
  for (const { productId, product } of valid) {
    try {
      const result = await StoreInventory.updateOne(
        { storeId: new mongoose.Types.ObjectId(storeId), productId: new mongoose.Types.ObjectId(productId) },
        {
          $setOnInsert: {
            quantity: resolveCatalogStock(product) || SODAKKU_UNPROVISIONED_STOCK,
            reservedQty: 0,
            isAvailable: true,
            lowStockThreshold: 5,
          },
        },
        { upsert: true },
      );
      if (result.upsertedCount > 0) created = true;
    } catch (err) {
      // Another checkout created the same row first; the unique index kept only one.
      if ((err as { code?: number })?.code !== 11000) throw err;
      created = true;
    }
  }
  if (created) clearSellableStockCache();
}

/** Above this, a store-scoped search must not put every product id into one `$in`. */
export const STORE_SEARCH_ID_CAP = 4_000;

export type StoreSearchPlan =
  | { mode: 'in'; ids: unknown[] }
  | { mode: 'notIn'; ids: unknown[] }
  | { mode: 'postfilter' };

/**
 * Small stores keep an indexed `$in` of sellable product ids.
 * Large stores search the catalog text index, then drop rows with no live stock.
 * On Sodakku a product with no inventory row is still for sale, so only the
 * sold-out rows are excluded.
 */
export function planStoreSearch(
  rows: Array<{ productId?: unknown; quantity?: number; reservedQty?: number; isAvailable?: boolean }>,
  cap = STORE_SEARCH_ID_CAP,
): StoreSearchPlan {
  if (rows.length > cap) return { mode: 'postfilter' };
  if (getBrandId() === 'sodakku') {
    const soldOut = rows.filter((row) => row?.productId && sellableFromInventoryRow(row) <= 0);
    return { mode: 'notIn', ids: soldOut.map((row) => row.productId) };
  }
  const ids: unknown[] = [];
  for (const row of rows) {
    if (!row?.productId) continue;
    if (sellableFromInventoryRow(row) <= 0) continue;
    ids.push(row.productId);
  }
  return { mode: 'in', ids };
}

/** Resolves live storeQty first (single DB round trip), then applies assertStockAllows. */
export async function assertStockAllowsAsync(
  product: ProductStockFields | null | undefined,
  requestedQty: number,
  existingCartQty = 0,
  mode: 'set' | 'add' = 'set',
  options: { storeId?: string | null; inventoryOnly?: boolean } = {},
): Promise<StockCheckResult> {
  if (!product) return { error: 'Product not found' };
  if (options.inventoryOnly) {
    if (!options.storeId) return { error: 'This address is not covered by a dark store.' };
    const id = String(product._id || product.id || '');
    const ids = toProductObjectIds([product._id || product.id]);
    const snapshot = await getStoreInventorySnapshot(ids, options.storeId);
    let available = snapshot.qty.get(id) || 0;
    // Same Sodakku rule as browse: missing inventory is unprovisioned, not sold out.
    if (available <= 0 && getBrandId() === 'sodakku' && !snapshot.present.has(id)) {
      available = resolveCatalogStock(product) || SODAKKU_UNPROVISIONED_STOCK;
    }
    return assertStoreSellable(product, requestedQty, existingCartQty, mode, available);
  }
  const available = await resolveAvailableStockForProduct(product, options);
  return assertStockAllows(product, requestedQty, existingCartQty, mode, available);
}
