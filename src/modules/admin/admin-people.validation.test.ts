import {
  adjustEarningsSchema,
  customerNoteSchema,
  customerWalletCreditSchema,
  generatePayoutRunSchema,
  updateCustomerSchema,
  updateRiderProfileSchema,
  workforceStatusSchema,
} from './admin-people.validation';

describe('updateCustomerSchema', () => {
  it('normalises email, phone and the status badge', () => {
    const parsed = updateCustomerSchema.parse({ name: 'Priya S', email: ' Priya@Example.COM ', phoneNumber: '+91 98765 43210', status: { label: 'Active' } });
    expect(parsed).toEqual({ name: 'Priya S', email: 'priya@example.com', phoneNumber: '9876543210', status: 'active' });
  });

  it('requires a reason to block', () => {
    expect(updateCustomerSchema.safeParse({ status: 'blocked' }).success).toBe(false);
    expect(updateCustomerSchema.safeParse({ status: { label: 'Blocked' }, reason: 'Repeated COD refusals' }).success).toBe(true);
  });

  it('rejects empty, unknown and invalid input', () => {
    expect(updateCustomerSchema.safeParse({}).success).toBe(false);
    expect(updateCustomerSchema.safeParse({ walletBalance: 100 }).success).toBe(false);
    expect(updateCustomerSchema.safeParse({ phoneNumber: '12345' }).success).toBe(false);
    expect(updateCustomerSchema.safeParse({ email: 'not-an-email' }).success).toBe(false);
    expect(updateCustomerSchema.safeParse({ name: '<script>' }).success).toBe(false);
    expect(updateCustomerSchema.safeParse({ status: 'deleted' }).success).toBe(false);
  });
});

describe('customer wallet credit and notes', () => {
  it('accepts a capped amount with a reason', () => {
    expect(customerWalletCreditSchema.parse({ amount: '250', reason: 'Late delivery goodwill' })).toEqual({ amount: 250, reason: 'Late delivery goodwill' });
  });

  it('rejects zero, over-cap, 3-decimal amounts and missing reasons', () => {
    for (const body of [
      { amount: 0, reason: 'Goodwill credit' },
      { amount: 10001, reason: 'Goodwill credit' },
      { amount: 10.555, reason: 'Goodwill credit' },
      { amount: 100 },
      { amount: 100, reason: 'ok' },
    ]) {
      expect(customerWalletCreditSchema.safeParse(body).success).toBe(false);
    }
  });

  it('requires a non-trivial note', () => {
    expect(customerNoteSchema.safeParse({ note: ' ' }).success).toBe(false);
    expect(customerNoteSchema.parse({ note: '  Prefers evening slots ' })).toEqual({ note: 'Prefers evening slots' });
  });
});

describe('workforceStatusSchema', () => {
  it('requires a reason only to suspend', () => {
    expect(workforceStatusSchema.safeParse({ status: 'SUSPENDED' }).success).toBe(false);
    expect(workforceStatusSchema.safeParse({ status: 'suspended', note: 'No-show x3' }).success).toBe(true);
    expect(workforceStatusSchema.parse({ status: 'active' })).toEqual({ status: 'ACTIVE' });
  });

  it('rejects statuses other than ACTIVE / SUSPENDED', () => {
    expect(workforceStatusSchema.safeParse({ status: 'REJECTED' }).success).toBe(false);
    expect(workforceStatusSchema.safeParse({ status: 'ACTIVE', extra: 1 }).success).toBe(false);
  });
});

describe('updateRiderProfileSchema', () => {
  it('accepts a valid partial edit and uppercases the registration', () => {
    const parsed = updateRiderProfileSchema.parse({ vehicleType: 'scooter', vehicleRegistrationNumber: 'tn 09 ab 1234' });
    expect(parsed).toEqual({ vehicleType: 'scooter', vehicleRegistrationNumber: 'TN 09 AB 1234' });
  });

  it('rejects bad vehicle, registration, contact phone and empty edits', () => {
    expect(updateRiderProfileSchema.safeParse({}).success).toBe(false);
    expect(updateRiderProfileSchema.safeParse({ vehicleType: 'truck' }).success).toBe(false);
    expect(updateRiderProfileSchema.safeParse({ vehicleRegistrationNumber: '1234' }).success).toBe(false);
    expect(updateRiderProfileSchema.safeParse({ emergencyContact: { name: 'Ravi', phone: '12' } }).success).toBe(false);
    expect(updateRiderProfileSchema.safeParse({ phone: '9876543210' }).success).toBe(false);
  });
});

describe('adjustEarningsSchema', () => {
  it('accepts credit and debit with a reason', () => {
    expect(adjustEarningsSchema.parse({ type: 'debit', amount: 75.5, reason: 'Damaged bag recovery' })).toEqual({ type: 'debit', amount: 75.5, reason: 'Damaged bag recovery' });
  });

  it('rejects unknown type, negative amount and missing reason', () => {
    expect(adjustEarningsSchema.safeParse({ type: 'bonus', amount: 10, reason: 'Festival bonus' }).success).toBe(false);
    expect(adjustEarningsSchema.safeParse({ type: 'credit', amount: -10, reason: 'Festival bonus' }).success).toBe(false);
    expect(adjustEarningsSchema.safeParse({ type: 'credit', amount: 10 }).success).toBe(false);
  });
});

describe('generatePayoutRunSchema', () => {
  it('accepts a Monday for a known workforce', () => {
    expect(generatePayoutRunSchema.safeParse({ weekStart: '2026-09-28', workforce: 'rider' }).success).toBe(true);
  });

  it('rejects non-Mondays, invalid dates and unknown workforces', () => {
    expect(generatePayoutRunSchema.safeParse({ weekStart: '2026-09-29', workforce: 'rider' }).success).toBe(false);
    expect(generatePayoutRunSchema.safeParse({ weekStart: '2026-02-30', workforce: 'rider' }).success).toBe(false);
    expect(generatePayoutRunSchema.safeParse({ weekStart: '2026-09-28', workforce: 'vendor' }).success).toBe(false);
  });
});
