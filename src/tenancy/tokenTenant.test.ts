import jwt from 'jsonwebtoken';
import { tenantClaim, tokenTenantError } from './tokenTenant';

describe('token tenant claim', () => {
  it('existing Selorg tokens (no claim) stay valid for Selorg', () => {
    expect(tokenTenantError({ id: 'u1' }, 'selorg')).toBeNull();
    expect(tokenTenantError({ id: 'u1', tenant: 'selorg' }, 'selorg')).toBeNull();
    expect(tokenTenantError({ id: 'u1' }, undefined)).toBeNull();
  });

  it('a Sodakku token is refused by Selorg', () => {
    expect(tokenTenantError({ id: 'u1', tenant: 'sodakku' }, 'selorg')).not.toBeNull();
  });

  it('Sodakku requires its own claim: claimless or Selorg tokens are refused', () => {
    expect(tokenTenantError({ id: 'u1' }, 'sodakku')).not.toBeNull();
    expect(tokenTenantError({ id: 'u1', tenant: 'selorg' }, 'sodakku')).not.toBeNull();
    expect(tokenTenantError({ id: 'u1', tenant: 'sodakku' }, 'sodakku')).toBeNull();
  });

  it('non-object payloads are refused for a partner', () => {
    expect(tokenTenantError('raw' as never, 'sodakku')).not.toBeNull();
    expect(tokenTenantError(null as never, 'sodakku')).not.toBeNull();
  });

  it('Selorg tokens are minted unchanged; partners get their claim', () => {
    expect(tenantClaim('selorg')).toEqual({});
    expect(tenantClaim('sodakku')).toEqual({ tenant: 'sodakku' });
  });

  it('a token signed with one brand secret does not verify with the other', () => {
    const token = jwt.sign({ id: 'u1', ...tenantClaim('sodakku') }, 'sodakku-test-secret-0123456789abcdef');
    expect(() => jwt.verify(token, 'selorg-test-secret-0123456789abcdef')).toThrow();
  });
});
