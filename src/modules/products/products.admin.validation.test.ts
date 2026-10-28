import { createProductSchema, pickProductWrite, updateProductSchema } from './products.admin.validation';

describe('product admin write allow-list', () => {
  it('drops rating, soldCount, and deletedAt', () => {
    expect(pickProductWrite({
      sku: 'SKU-1',
      name: 'Papaya',
      status: 'active',
      rating: 5,
      ratingCount: 9,
      soldCount: 100,
      deletedAt: '2020-01-01',
    })).toEqual({ sku: 'SKU-1', name: 'Papaya', status: 'active' });
  });

  it('accepts a status-only publish update', () => {
    const parsed = updateProductSchema.safeParse({ status: 'active', deletedAt: new Date() });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual({ status: 'active' });
  });

  it('requires sku and name on create', () => {
    expect(createProductSchema.safeParse({ price: 10, soldCount: 4 }).success).toBe(false);
    const parsed = createProductSchema.safeParse({ sku: 'S1', name: 'Mango', price: 10, rating: 5 });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.rating).toBeUndefined();
  });
});
