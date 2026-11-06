const find = jest.fn();

jest.mock('./store-inventory.model', () => ({
  StoreInventory: {
    find: (...args: unknown[]) => find(...args),
  },
}));

import { clearSellableStockCache, getStoreSellableQtyMap } from './products.stock';

const PID = '507f1f77bcf86cd799439011';
const STORE = '507f1f77bcf86cd799439099';

function rows(quantity: number) {
  find.mockImplementation(() => ({
    select: () => ({
      lean: () => Promise.resolve([{ productId: PID, quantity, reservedQty: 0, isAvailable: true, storeId: STORE }]),
    }),
  }));
}

describe('sellable stock cache invalidation', () => {
  beforeEach(() => {
    find.mockReset();
    clearSellableStockCache();
  });

  it('serves a fresh quantity after the cache is cleared', async () => {
    rows(100);
    expect((await getStoreSellableQtyMap([PID], STORE)).get(PID)).toBe(100);
    rows(500);
    expect((await getStoreSellableQtyMap([PID], STORE)).get(PID)).toBe(100);
    clearSellableStockCache();
    expect((await getStoreSellableQtyMap([PID], STORE)).get(PID)).toBe(500);
    expect(find).toHaveBeenCalledTimes(2);
  });
});
