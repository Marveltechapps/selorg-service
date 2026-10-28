import { customerAuthDecision } from './auth.middleware';

describe('customerAuthDecision', () => {
  it('refuses a token whose customer record is gone', () => {
    expect(customerAuthDecision(null)).toBe('missing');
    expect(customerAuthDecision(undefined)).toBe('missing');
  });

  it('refuses blocked and inactive accounts and accepts an active profile', () => {
    expect(customerAuthDecision({ status: 'blocked' })).toBe('blocked');
    expect(customerAuthDecision({ status: 'inactive' })).toBe('inactive');
    expect(customerAuthDecision({ status: 'active' })).toBe('ok');
  });
});
