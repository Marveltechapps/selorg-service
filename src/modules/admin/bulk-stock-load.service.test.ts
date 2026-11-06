import { actionFor, matchPolicy } from '../../config/rbac-routes';
import { decideStockChange } from './bulk-stock-load.service';
import { bulkStockLoadSchema } from './bulk-stock-load.validation';
import { inStockFacetCount, withCatalogInStockFilter } from '../categories/categories.stock-filter';

describe('bulk stock change rules', () => {
  it('adds quantity without dropping reserved stock', () => {
    expect(decideStockChange('add', 10, 4, 100)).toEqual({ ok: true, previous: 10, updated: 110, reserved: 4 });
  });

  it('sets on-hand when the new quantity still covers reserved units', () => {
    expect(decideStockChange('set', 10, 4, 100)).toEqual({ ok: true, previous: 10, updated: 100, reserved: 4 });
    expect(decideStockChange('set', 10, 4, 4).ok).toBe(true);
  });

  it('refuses a set that would fall below reserved stock', () => {
    const decision = decideStockChange('set', 10, 4, 3);
    expect(decision.ok).toBe(false);
    expect(decision.updated).toBe(10);
    expect(decision.reserved).toBe(4);
  });

  it('refuses an add that would pass the stock cap', () => {
    expect(decideStockChange('add', 1_000_000, 0, 1).ok).toBe(false);
  });

  it('accepts the quantities admins load from the dashboard', () => {
    for (const qty of [100, 200, 500, 1000, 37]) {
      expect(decideStockChange('set', 0, 0, qty)).toMatchObject({ ok: true, updated: qty });
      expect(decideStockChange('add', 5, 1, qty)).toMatchObject({ ok: true, updated: 5 + qty, reserved: 1 });
    }
  });
});

describe('bulk stock request validation', () => {
  const base = {
    mode: 'add' as const,
    quantity: 100,
    allStores: true,
    allProducts: true,
    allCategories: true,
    idempotencyKey: 'bulk-key-100',
  };

  it('accepts all stores and all products', () => {
    expect(bulkStockLoadSchema.safeParse(base).success).toBe(true);
  });

  it('rejects a missing store selection and a negative quantity', () => {
    expect(bulkStockLoadSchema.safeParse({ ...base, allStores: false, storeIds: [] }).success).toBe(false);
    expect(bulkStockLoadSchema.safeParse({ ...base, quantity: 0 }).success).toBe(false);
    expect(bulkStockLoadSchema.safeParse({ ...base, quantity: -5 }).success).toBe(false);
  });

  it('requires products and categories when those scopes are narrowed', () => {
    expect(bulkStockLoadSchema.safeParse({ ...base, allProducts: false, productIds: [] }).success).toBe(false);
    expect(bulkStockLoadSchema.safeParse({ ...base, allCategories: false, categoryIds: [] }).success).toBe(false);
  });
});

describe('bulk stock route access', () => {
  it('lets catalog and store editors update stock, and keeps the job read on the same grant', () => {
    const post = matchPolicy('/admin/store-warehouse/inventories/bulk-load');
    const preview = matchPolicy('/admin/store-warehouse/inventories/bulk-load/preview');
    const job = matchPolicy('/admin/store-warehouse/inventories/bulk-load/507f1f77bcf86cd799439011');
    expect(post?.policy.modules).toEqual(['catalog', 'store-inv', 'ds-products']);
    expect(actionFor('POST', '/admin/store-warehouse/inventories/bulk-load', post!.policy)).toBe('edit');
    expect(actionFor('POST', '/admin/store-warehouse/inventories/bulk-load/preview', preview!.policy)).toBe('edit');
    expect(actionFor('GET', '/admin/store-warehouse/inventories/bulk-load/507f1f77bcf86cd799439011', job!.policy)).toBe('edit');
    expect(matchPolicy('/admin/store-warehouse/inventories')?.policy.modules).toEqual(['store-inv', 'ds-products']);
  });
});

describe('category listing stock source', () => {
  it('does not hide store-stocked products behind catalog fixed stock', () => {
    const query = { classification: 'Style' };
    expect(withCatalogInStockFilter(query, '507f1f77bcf86cd799439011', 'true')).toBe(query);
    expect(withCatalogInStockFilter(query, '', 'true')).toEqual({
      $and: [query, { $or: [{ stock: { $gt: 0 } }, { stockQuantity: { $gt: 0 } }] }],
    });
  });

  it('counts a store sellable listing as in stock', () => {
    expect(inStockFacetCount(true, 12, 0)).toBe(12);
    expect(inStockFacetCount(false, 12, 3)).toBe(3);
  });
});
