/**
 * Category pages with a delivery store must use dark-store sellable stock.
 * Catalog `stock` / `stockQuantity` is the master-sheet fixed stock and is often 0
 * while StoreInventory has units the customer can buy.
 */
export function categoryListingUsesStoreStock(storeId?: string | null): boolean {
  return Boolean(storeId && String(storeId).trim());
}

export function withCatalogInStockFilter(
  query: Record<string, unknown>,
  storeId: string | null | undefined,
  inStock: string | undefined,
): Record<string, unknown> {
  if (categoryListingUsesStoreStock(storeId)) return query;
  if (String(inStock || '').toLowerCase() !== 'true') return query;
  return { $and: [query, { $or: [{ stock: { $gt: 0 } }, { stockQuantity: { $gt: 0 } }] }] };
}

/** When the listing is already the store's sellable set, the in-stock chip is that set. */
export function inStockFacetCount(storeSellableListing: boolean, listingTotal: number, catalogFacet: number): number {
  if (storeSellableListing) return listingTotal;
  return catalogFacet;
}
