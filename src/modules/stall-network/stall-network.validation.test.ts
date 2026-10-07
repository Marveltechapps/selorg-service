import {
  adjustEarningSchema,
  calculateEarningsSchema,
  payEarningSchema,
  createAdSchema,
  createConversionSchema,
  createRuleSchema,
  issueSamplesSchema,
  updateRuleSchema,
  createEmployeeSchema,
  createStallSchema, deactivateStallSchema, updateStallSchema } from './stall-network.validation';

const AREA = '6ac5225a0e0054b02ad3764b';

describe('stall network validation', () => {
  const employee = { name: 'Ravi Kumar', phone: '9876543210', areaId: AREA, fixedSalary: 15000, joinedOn: '2026-10-01' };

  it('accepts a valid employee and coerces salary', () => {
    const out = createEmployeeSchema.parse({ ...employee, fixedSalary: '15000', email: '' });
    expect(out.fixedSalary).toBe(15000);
  });

  it.each([
    ['phone', { phone: '5876543210' }],
    ['impossible date', { joinedOn: '2026-02-30' }],
    ['salary floor', { fixedSalary: 7999 }],
    ['fractional salary', { fixedSalary: 15000.5 }],
    ['email', { email: 'ravi@' }],
    ['unknown field', { role: 'admin' }],
  ])('rejects bad %s', (_label, patch) => {
    expect(createEmployeeSchema.safeParse({ ...employee, ...patch }).success).toBe(false);
  });

  it('requires closing after opening time on create and edit', () => {
    const stall = { areaId: AREA, name: 'Anna Nagar Metro', address: 'Opp. Metro Gate 2', openTime: '10:00', closeTime: '09:00', days: 'all_days' };
    expect(createStallSchema.safeParse(stall).success).toBe(false);
    expect(createStallSchema.safeParse({ ...stall, closeTime: '19:00' }).success).toBe(true);
    expect(updateStallSchema.safeParse({ openTime: '20:00', closeTime: '19:00' }).success).toBe(false);
  });

  it('keeps the conversion funnel in order', () => {
    const conv = { stallId: AREA, customerName: 'Priya', phone: '9876543210', locality: 'Adyar', appDownloaded: true };
    expect(createConversionSchema.safeParse(conv).success).toBe(true);
    expect(createConversionSchema.safeParse({ ...conv, appDownloaded: false, registered: true }).success).toBe(false);
    expect(createConversionSchema.safeParse({ ...conv, registered: false, orderPlaced: true }).success).toBe(false);
  });

  it('validates ad window and targeting', () => {
    const ad = { title: 'Monsoon hero', type: 'banner', campaign: 'Monsoon', scope: 'stalls', stallIds: [AREA], startDate: '2026-10-10', endDate: '2026-10-20' };
    expect(createAdSchema.safeParse(ad).success).toBe(true);
    expect(createAdSchema.safeParse({ ...ad, endDate: '2026-10-09' }).success).toBe(false);
    expect(createAdSchema.safeParse({ ...ad, stallIds: [] }).success).toBe(false);
    expect(createAdSchema.safeParse({ ...ad, scope: 'all', stallIds: [] }).success).toBe(true);
    expect(createAdSchema.safeParse({ ...ad, budget: -1 }).success).toBe(false);
  });

  it('validates sample quantities and incentive rule windows', () => {
    expect(issueSamplesSchema.safeParse({ productId: AREA, stallId: AREA, qty: '25', source: 'vendor_supply' }).success).toBe(true);
    expect(issueSamplesSchema.safeParse({ productId: AREA, stallId: AREA, qty: 1001, source: 'vendor_supply' }).success).toBe(false);
    const rule = { name: 'First order bonus', metric: 'first_orders', type: 'per_unit', amount: 40, effectiveFrom: '2026-10-01' };
    const parsed = createRuleSchema.parse(rule);
    expect(parsed).toMatchObject({ period: 'monthly', threshold: 1, areaId: null, effectiveTo: null });
    expect(createRuleSchema.safeParse({ ...rule, effectiveTo: '2026-09-30' }).success).toBe(false);
    expect(updateRuleSchema.safeParse({ changeNote: 'only a note' }).success).toBe(false);
  });

  it('needs a target stall when the employee is reassigned on deactivation', () => {
    const base = { reason: 'site_lost', staffAction: 'reassign', note: 'Lease ended' };
    expect(deactivateStallSchema.safeParse(base).success).toBe(false);
    expect(deactivateStallSchema.safeParse({ ...base, targetStallId: AREA }).success).toBe(true);
    expect(deactivateStallSchema.safeParse({ ...base, staffAction: 'unassign' }).success).toBe(true);
  });

  it('validates earnings month, adjustments and payment details', () => {
    expect(calculateEarningsSchema.safeParse({ period: '2026-09' }).success).toBe(true);
    expect(calculateEarningsSchema.safeParse({ period: '2026-13' }).success).toBe(false);
    expect(adjustEarningSchema.safeParse({ deduction: 500, note: 'ok' }).success).toBe(false);
    expect(adjustEarningSchema.safeParse({ deduction: -1, note: 'Late for 2 days' }).success).toBe(false);
    const pay = { paidOn: '2026-10-05', method: 'bank_transfer', reference: 'UTR123456' };
    expect(payEarningSchema.safeParse(pay).success).toBe(true);
    expect(payEarningSchema.safeParse({ ...pay, reference: '' }).success).toBe(false);
    expect(payEarningSchema.safeParse({ paidOn: '2026-10-05', method: 'cash' }).success).toBe(true);
    expect(payEarningSchema.safeParse({ ...pay, method: 'cheque' }).success).toBe(false);
  });
});
