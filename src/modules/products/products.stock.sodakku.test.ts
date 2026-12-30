const find = jest.fn();
const updateOne = jest.fn();
const getBrandId = jest.fn(() => 'sodakku');

jest.mock('./store-inventory.model', () => ({
  StoreInventory: {
    find: (...args: unknown[]) => find(...args),
    updateOne: (...args: unknown[]) => updateOne(...args),
  },
}));

jest.mock('../../config/brand', () => ({
  getBrandId: () => getBrandId(),
}));

import {
  attachLiveSellableStock,
  clearSellableStockCache,
  planStoreSearch,
  provisionMissingStoreInventory,
  SODAKKU_UNPROVISIONED_STOCK,
} from './products.stock';

const PID = '507f1f77bcf86cd799439011';
const STORE_ID = '507f1f77bcf86cd799439022';

function mockRows(rows: Array<{ productId: string; quantity: number; reservedQty?: number; isAvailable?: boolean }>) {
  find.mockImplementation(() => ({
    select: () => ({
      lean: () =>
        Promise.resolve(
          rows.map((row) => ({
            productId: row.productId,
            quantity: row.quantity,
            reservedQty: row.reservedQty ?? 0,
            isAvailable: row.isAvailable !== false,
          })),
        ),
    }),
  }));
}

describe('Sodakku unprovisioned catalog stock', () => {
  beforeEach(() => {
    find.mockReset();
    getBrandId.mockReturnValue('sodakku');
    clearSellableStockCache();
  });

  it('keeps a Sodakku product shoppable when no store inventory row exists', async () => {
    mockRows([]);
    const [product] = await attachLiveSellableStock([{ _id: PID, stockQuantity: 0 }]);
    expect(product.availableStock).toBe(SODAKKU_UNPROVISIONED_STOCK);
  });

  it('keeps a Sodakku product out of stock when inventory exists at zero', async () => {
    mockRows([{ productId: PID, quantity: 0 }]);
    const [product] = await attachLiveSellableStock([{ _id: PID, stockQuantity: 0 }]);
    expect(product.availableStock).toBe(0);
  });

  it('does not invent stock for Selorg when inventory is missing', async () => {
    getBrandId.mockReturnValue('selorg');
    mockRows([]);
    const [product] = await attachLiveSellableStock([{ _id: PID, stockQuantity: 0 }]);
    expect(product.availableStock).toBe(0);
  });
});

describe('planStoreSearch on Sodakku', () => {
  it('hides only sold-out rows, so products with no inventory row stay listed', () => {
    getBrandId.mockReturnValue('sodakku');
    expect(planStoreSearch([])).toEqual({ mode: 'notIn', ids: [] });
    expect(
      planStoreSearch([
        { productId: 'in-stock', quantity: 99, reservedQty: 1 },
        { productId: 'sold-out', quantity: 0 },
        { productId: 'all-reserved', quantity: 2, reservedQty: 2 },
        { productId: 'switched-off', quantity: 5, isAvailable: false },
      ]),
    ).toEqual({ mode: 'notIn', ids: ['sold-out', 'all-reserved', 'switched-off'] });
  });
});

describe('provisionMissingStoreInventory', () => {
  beforeEach(() => {
    updateOne.mockReset();
    updateOne.mockResolvedValue({ upsertedCount: 1 });
    getBrandId.mockReturnValue('sodakku');
  });

  it('inserts the assumed quantity without changing an existing row', async () => {
    await provisionMissingStoreInventory([{ productId: PID, product: { stockQuantity: 0 } }], STORE_ID);

    expect(updateOne).toHaveBeenCalledTimes(1);
    const [filter, update, options] = updateOne.mock.calls[0];
    expect(String(filter.storeId)).toBe(STORE_ID);
    expect(String(filter.productId)).toBe(PID);
    expect(Object.keys(update)).toEqual(['$setOnInsert']);
    expect(update.$setOnInsert).toMatchObject({ quantity: SODAKKU_UNPROVISIONED_STOCK, reservedQty: 0, isAvailable: true });
    expect(options).toEqual({ upsert: true });
  });

  it('uses catalog stock when the product has it', async () => {
    await provisionMissingStoreInventory([{ productId: PID, product: { stockQuantity: 12 } }], STORE_ID);
    expect(updateOne.mock.calls[0][1].$setOnInsert.quantity).toBe(12);
  });

  it('accepts a row created by a concurrent checkout but surfaces other errors', async () => {
    updateOne.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: 11000 }));
    await expect(provisionMissingStoreInventory([{ productId: PID }], STORE_ID)).resolves.toBeUndefined();

    updateOne.mockRejectedValueOnce(new Error('connection lost'));
    await expect(provisionMissingStoreInventory([{ productId: PID }], STORE_ID)).rejects.toThrow('connection lost');
  });

  it('writes nothing for Selorg', async () => {
    getBrandId.mockReturnValue('selorg');
    await provisionMissingStoreInventory([{ productId: PID }], STORE_ID);
    expect(updateOne).not.toHaveBeenCalled();
  });
});
