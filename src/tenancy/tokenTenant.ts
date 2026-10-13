import { DEFAULT_BRAND, type BrandKey } from '../config/brands';

/**
 * Binds a verified JWT to the tenant serving the request, so a token minted for one brand is
 * refused by the other even if both brands ever shared a signing secret.
 *
 * Selorg tokens issued before tenancy carry no `tenant` claim and stay valid for Selorg.
 * A partner brand only accepts tokens carrying its own claim.
 */
export function tokenTenantError(payload: Record<string, unknown> | null | undefined, brand: BrandKey | undefined): string | null {
  const serving = brand ?? DEFAULT_BRAND;
  const claim = payload && typeof payload.tenant === 'string' ? payload.tenant : null;
  if (serving === DEFAULT_BRAND) {
    return claim === null || claim === DEFAULT_BRAND ? null : 'Token belongs to another brand.';
  }
  return claim === serving ? null : 'Token belongs to another brand.';
}

/** Claim to add when minting a token. Empty for Selorg so existing token shapes are unchanged. */
export function tenantClaim(brand: BrandKey | undefined): Record<string, string> {
  return !brand || brand === DEFAULT_BRAND ? {} : { tenant: brand };
}
