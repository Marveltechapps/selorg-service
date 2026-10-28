import { updateCouponSchema } from './coupons.validation';

describe('updateCouponSchema', () => {
  it('keeps a pause payload and drops usageCount', () => {
    const parsed = updateCouponSchema.safeParse({ status: 'paused', isActive: false, usageCount: 999 });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.status).toBe('paused');
    expect(parsed.data.isActive).toBe(false);
    expect('usageCount' in parsed.data).toBe(false);
  });
});
