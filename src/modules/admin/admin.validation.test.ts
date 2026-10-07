import { changePasswordSchema, searchQuerySchema, updateProfileSchema } from './admin.validation';

describe('updateProfileSchema', () => {
  it('accepts a name with an optional Indian mobile', () => {
    expect(updateProfileSchema.parse({ name: '  Priya R. ', phone: '9876543210' })).toEqual({ name: 'Priya R.', phone: '9876543210' });
    expect(updateProfileSchema.parse({ name: 'Priya', phone: '' })).toEqual({ name: 'Priya', phone: '' });
  });

  it('rejects bad names, bad phones and unknown fields', () => {
    expect(updateProfileSchema.safeParse({ name: 'P' }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ name: '<script>' }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ name: 'Priya', phone: '1234567890' }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ name: 'Priya', role: 'super_admin' }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ name: 'Priya', email: 'x@y.z' }).success).toBe(false);
  });
});

describe('changePasswordSchema', () => {
  it('requires a strong password different from the current one', () => {
    expect(changePasswordSchema.safeParse({ currentPassword: 'old', newPassword: 'abcd1234' }).success).toBe(true);
    expect(changePasswordSchema.safeParse({ currentPassword: 'old', newPassword: 'short1' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ currentPassword: 'old', newPassword: 'lettersonly' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ currentPassword: 'old', newPassword: '12345678' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ currentPassword: 'abcd1234', newPassword: 'abcd1234' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ currentPassword: '', newPassword: 'abcd1234' }).success).toBe(false);
  });
});

describe('searchQuerySchema', () => {
  it('needs 2–60 characters and caps the per-type limit', () => {
    expect(searchQuerySchema.parse({ q: ' ab ' })).toEqual({ q: 'ab', limit: 5 });
    expect(searchQuerySchema.safeParse({ q: 'a' }).success).toBe(false);
    expect(searchQuerySchema.safeParse({ q: 'x'.repeat(61) }).success).toBe(false);
    expect(searchQuerySchema.safeParse({ q: 'ab', limit: '50' }).success).toBe(false);
    expect(searchQuerySchema.safeParse({ q: 'ab', storeId: 'x' }).success).toBe(false);
  });
});
