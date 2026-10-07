import { assignStallsSchema, createManagerSchema } from './stall-manager.validation';
import { redactSecrets } from '../../middleware/validate.middleware';

const S1 = '6ac5225a0e0054b02ad3764b';
const S2 = '6ac5225a0e0054b02ad3764c';

describe('stall manager validation', () => {
  const manager = { name: 'Priya R', email: 'Priya.R@Selorg.in', password: 'Stall2026', phone: '9876543210', stallIds: [S1, S2] };

  it('accepts several stalls and lower-cases the email', () => {
    const out = createManagerSchema.parse(manager);
    expect(out.email).toBe('priya.r@selorg.in');
    expect(out.stallIds).toEqual([S1, S2]);
  });

  it('still accepts the single stallId the old form sent', () => {
    const { stallIds: _ignored, ...rest } = manager;
    expect(createManagerSchema.parse({ ...rest, stallId: S1 }).stallIds).toEqual([S1]);
  });

  it.each([
    ['no stall', { stallIds: [] }],
    ['duplicate stall', { stallIds: [S1, S1] }],
    ['bad stall id', { stallIds: ['abc'] }],
    ['weak password', { password: 'password' }],
    ['phone', { phone: '1234567890' }],
    ['digits in name', { name: 'Priya 2' }],
    ['unknown field', { role: 'super_admin' }],
  ])('rejects %s', (_label, patch) => {
    expect(createManagerSchema.safeParse({ ...manager, ...patch }).success).toBe(false);
  });

  it('assigning needs 1–20 distinct stalls', () => {
    expect(assignStallsSchema.safeParse({ stallIds: [S1] }).success).toBe(true);
    expect(assignStallsSchema.safeParse({ stallIds: [] }).success).toBe(false);
    expect(assignStallsSchema.safeParse({ stallIds: Array.from({ length: 21 }, (_, i) => S1.slice(0, 22) + String(i).padStart(2, '0')) }).success).toBe(false);
  });

  it('keeps passwords out of validation logs', () => {
    expect(redactSecrets({ email: 'a@b.in', password: 'Stall2026', nested: [{ otp: '1234' }] })).toEqual({
      email: 'a@b.in',
      password: '[redacted]',
      nested: [{ otp: '[redacted]' }],
    });
  });
});
