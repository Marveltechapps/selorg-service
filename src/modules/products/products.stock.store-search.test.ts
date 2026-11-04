import { planStoreSearch, STORE_SEARCH_ID_CAP } from './products.stock';

describe('planStoreSearch', () => {
  it('keeps only sellable ids for a small store', () => {
    const plan = planStoreSearch([
      { productId: 'a', quantity: 4, reservedQty: 1, isAvailable: true },
      { productId: 'b', quantity: 1, reservedQty: 1, isAvailable: true },
      { productId: 'c', quantity: 3, reservedQty: 0, isAvailable: false },
    ]);
    expect(plan).toEqual({ mode: 'in', ids: ['a'] });
  });

  it('refuses a giant $in when the store catalog exceeds the cap', () => {
    const rows = Array.from({ length: STORE_SEARCH_ID_CAP + 1 }, (_, i) => ({
      productId: `p${i}`,
      quantity: 2,
      reservedQty: 0,
      isAvailable: true,
    }));
    expect(planStoreSearch(rows)).toEqual({ mode: 'postfilter' });
  });
});
