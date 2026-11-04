import { clearCustomerAuthCache, invalidateCustomerAuthCache, readCustomerAuthCache, writeCustomerAuthCache } from './customer-auth-cache';

describe('customer auth profile cache', () => {
  beforeEach(() => clearCustomerAuthCache());

  it('returns the same profile until it is invalidated', () => {
    writeCustomerAuthCache('user-1', { status: 'active', name: 'Asha' });
    expect(readCustomerAuthCache('user-1')).toMatchObject({ name: 'Asha' });
    invalidateCustomerAuthCache('user-1');
    expect(readCustomerAuthCache('user-1')).toBeNull();
  });
});
