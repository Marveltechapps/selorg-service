/**
 * Phase 29 — inventory find uses identity filters only; sellable rules stay in JS.
 */
const find = jest.fn();

jest.mock('./store-inventory.model', () => ({
  StoreInventory: {
    find: (...args: unknown[]) => find(...args),
  },
}));

import { clearSellableStockCache, getStoreSellableQtyMap } from './products.stock';

const PID_A = '507f1f77bcf86cd799439011';
const PID_B = '507f1f77bcf86cd799439012';
const STORE = '507f1f77bcf86cd799439099';

describe('Phase 29 getStoreSellableQtyMap query shape', () => {
  beforeEach(() => {
    find.mockReset();
    clearSellableStockCache();
  });

  it('queries by productId $in without isAvailable/quantity predicates', async () => {
    find.mockImplementation((filter: Record<string, unknown>) => {
      expect(filter.isAvailable).toBeUndefined();
      expect(filter.quantity).toBeUndefined();
      expect(filter.productId).toEqual({ $in: expect.any(Array) });
      expect(filter.storeId).toBeUndefined();
      return {
        select: () => ({
          lean: () =>
            Promise.resolve([
              { productId: PID_A, quantity: 5, reservedQty: 1, isAvailable: true, storeId: STORE },
              { productId: PID_B, quantity: 9, reservedQty: 0, isAvailable: false, storeId: STORE },
            ]),
        }),
      };
    });

    const map = await getStoreSellableQtyMap([PID_A, PID_B], null);
    expect(map.get(PID_A)).toBe(4);
    expect(map.has(PID_B)).toBe(false);
  });

  it('includes storeId in filter when scoped to a store', async () => {
    find.mockImplementation((filter: Record<string, unknown>) => {
      expect(String(filter.storeId)).toBe(STORE);
      expect(filter.isAvailable).toBeUndefined();
      return {
        select: () => ({
          lean: () =>
            Promise.resolve([
              { productId: PID_A, quantity: 2, reservedQty: 0, isAvailable: true, storeId: STORE },
            ]),
        }),
      };
    });

    const map = await getStoreSellableQtyMap([PID_A], STORE);
    expect(map.get(PID_A)).toBe(2);
  });
});
