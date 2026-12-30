import { isStaffEmailAllowed, staffEmailDomains } from './staff-email';
import { adminLoginSchema, createUserSchema, sendCreateUserOtpSchema } from '../modules/admin/admin.validation';
import { createManagerSchema } from '../modules/stall-managers/stall-manager.validation';

const original = process.env.STAFF_EMAIL_DOMAINS;
afterEach(() => {
  if (original === undefined) delete process.env.STAFF_EMAIL_DOMAINS;
  else process.env.STAFF_EMAIL_DOMAINS = original;
});

const user = (email: string) => ({ email, password: 'Passw0rd1', name: 'A' });

describe('staff email domains', () => {
  it('has no restriction until a domain is configured', () => {
    for (const value of [undefined, '', ' , ']) {
      expect(isStaffEmailAllowed('anyone@gmail.example', { STAFF_EMAIL_DOMAINS: value })).toBe(true);
    }
    delete process.env.STAFF_EMAIL_DOMAINS;
    expect(createUserSchema.safeParse(user('anyone@gmail.example')).success).toBe(true);
  });

  it('reads a list, ignoring case, spaces and a leading @', () => {
    expect(staffEmailDomains({ STAFF_EMAIL_DOMAINS: ' @Staff.Example, ops.example ' })).toEqual(['staff.example', 'ops.example']);
  });

  it('accepts only an exact domain match', () => {
    const env = { STAFF_EMAIL_DOMAINS: 'staff.example' };
    expect(isStaffEmailAllowed('Asha@STAFF.example', env)).toBe(true);
    for (const email of [
      'asha@other.example',
      'asha@notstaff.example',
      'asha@sub.staff.example',
      'asha@staff.example.attacker.example',
    ]) {
      expect(isStaffEmailAllowed(email, env)).toBe(false);
    }
  });

  it('applies to new dashboard accounts, with a clear message', () => {
    process.env.STAFF_EMAIL_DOMAINS = 'staff.example';
    expect(createUserSchema.safeParse(user('a@staff.example')).success).toBe(true);
    expect(sendCreateUserOtpSchema.safeParse({ email: 'a@staff.example' }).success).toBe(true);

    const refused = createUserSchema.safeParse(user('a@other.example'));
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.message).toBe('Use a staff email address on @staff.example');
    expect(sendCreateUserOtpSchema.safeParse({ email: 'a@other.example' }).success).toBe(false);

    const manager = createManagerSchema.safeParse({ email: 'a@other.example' });
    expect(manager.error?.issues.find((i) => i.path[0] === 'email')?.message).toBe('Use a staff email address on @staff.example');
  });

  it('never blocks sign-in for an existing account', () => {
    process.env.STAFF_EMAIL_DOMAINS = 'staff.example';
    expect(adminLoginSchema.safeParse({ email: 'existing@other.example', password: 'x' }).success).toBe(true);
  });
});
