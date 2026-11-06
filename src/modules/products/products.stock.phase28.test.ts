/**
 * Phase 28 — single-flight coalescing for getStoreSellableQtyMap.
 * Concurrent identical lookups must share one StoreInventory.find (clone Map on return).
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

function mockFindRows(rows: Array<{ productId: string; quantity: number; reservedQty?: number; isAvailable?: boolean }>) {
  find.mockImplementation(() => ({
    select: () => ({
      lean: () =>
        Promise.resolve(
          rows.map((r) => ({
            productId: r.productId,
            quantity: r.quantity,
            reservedQty: r.reservedQty ?? 0,
            isAvailable: r.isAvailable !== false,
            storeId: STORE,
          })),
        ),
    }),
  }));
}

describe('Phase 28 getStoreSellableQtyMap single-flight', () => {
  beforeEach(() => {
    find.mockReset();
    clearSellableStockCache();
  });

  it('coalesces concurrent identical product+store lookups into one find', async () => {
    let resolveLean!: (v: unknown) => void;
    const leanPromise = new Promise((resolve) => {
      resolveLean = resolve;
    });
    find.mockImplementation(() => ({
      select: () => ({
        lean: () => leanPromise,
      }),
    }));

    const p1 = getStoreSellableQtyMap([PID_A, PID_B], STORE);
    const p2 = getStoreSellableQtyMap([PID_B, PID_A], STORE); // same ids, different order
    expect(find).toHaveBeenCalledTimes(1);

    resolveLean([
      { productId: PID_A, quantity: 10, reservedQty: 2, isAvailable: true, storeId: STORE },
      { productId: PID_B, quantity: 5, reservedQty: 0, isAvailable: true, storeId: STORE },
    ]);

    const [m1, m2] = await Promise.all([p1, p2]);
    expect(m1.get(PID_A)).toBe(8);
    expect(m2.get(PID_A)).toBe(8);
    expect(m1.get(PID_B)).toBe(5);
    // Callers get independent Map instances
    m1.set(PID_A, 999);
    expect(m2.get(PID_A)).toBe(8);
  });

  it('does not coalesce different store scopes', async () => {
    mockFindRows([{ productId: PID_A, quantity: 3 }]);
    await Promise.all([
      getStoreSellableQtyMap([PID_A], STORE),
      getStoreSellableQtyMap([PID_A], null),
    ]);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('preserves sellable qty semantics (quantity - reserved, isAvailable)', async () => {
    mockFindRows([
      { productId: PID_A, quantity: 4, reservedQty: 1, isAvailable: true },
      { productId: PID_B, quantity: 9, reservedQty: 0, isAvailable: false },
    ]);
    const map = await getStoreSellableQtyMap([PID_A, PID_B], STORE);
    expect(map.get(PID_A)).toBe(3);
    expect(map.has(PID_B)).toBe(false);
  });
});
