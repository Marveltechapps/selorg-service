/**
 * AUD-06: admin create allow-lists reject unknown / protected fields.
 */
import { createFaqSchema } from '../faq/faq.validation';
import { createCallLogSchema } from '../shared/shared.validation';
import { createPromoUpliftSchema, createStockConflictSchema } from '../merch/merch.validation';
import { createStaffSchema } from './store-warehouse.validation';

describe('AUD-06 admin create mass assignment', () => {
  it('FAQ create rejects audit / unknown fields', () => {
    const bad = createFaqSchema.safeParse({
      question: 'Q?',
      answer: 'A',
      createdBy: 'attacker',
      createdAt: new Date().toISOString(),
      _id: '507f1f77bcf86cd799439011',
    });
    expect(bad.success).toBe(false);

    const good = createFaqSchema.parse({ question: 'Q?', answer: 'A', category: 'general' });
    expect(good).toEqual({ question: 'Q?', answer: 'A', category: 'general' });
  });

  it('call-log create rejects unknown fields', () => {
    const bad = createCallLogSchema.safeParse({
      fromRole: 'customer',
      toRole: 'support_agent',
      direction: 'inbound',
      status: 'initiated',
      startTime: new Date().toISOString(),
      createdBy: 'attacker',
    });
    expect(bad.success).toBe(false);
  });

  it('stock conflict / promo uplift reject protected fields', () => {
    expect(
      createStockConflictSchema.safeParse({
        sku: 'S1',
        name: 'N',
        category: 'C',
        region: 'R',
        availableStock: 1,
        committedStock: 2,
        shortfall: 1,
        createdAt: new Date().toISOString(),
      }).success,
    ).toBe(false);

    expect(
      createPromoUpliftSchema.safeParse({
        month: '2026-10',
        uplift: 1,
        revenue: 2,
        campaignsCount: 3,
        topCategory: 'Fruit',
        _id: 'x',
      }).success,
    ).toBe(false);
  });

  it('staff create rejects audit timestamps and unknown keys', () => {
    const bad = createStaffSchema.safeParse({
      name: 'Ravi',
      role: 'Picker',
      createdAt: new Date().toISOString(),
      createdBy: 'attacker',
    });
    expect(bad.success).toBe(false);

    const good = createStaffSchema.parse({ name: 'Ravi', role: 'Picker', status: 'Active' });
    expect(good).toEqual({ name: 'Ravi', role: 'Picker', status: 'Active' });
  });
});
