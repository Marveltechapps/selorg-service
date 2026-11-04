/**
 * Short-lived process cache of the customer document used by authenticateCustomer.
 * Every authenticated request used to call CustomerUser.findById. At peak that is
 * one Mongo round-trip per API call. Status changes invalidate the row immediately
 * on this process; other instances expire it within the TTL.
 */

type CachedProfile = Record<string, unknown>;

const MAX_ENTRIES = Math.min(50_000, Math.max(500, Number(process.env.AUTH_PROFILE_CACHE_MAX) || 8_000));
const TTL_MS = Math.min(60_000, Math.max(1_000, Number(process.env.AUTH_PROFILE_CACHE_TTL_MS) || 15_000));

const entries = new Map<string, { profile: CachedProfile; expiresAt: number }>();

function touch(id: string, entry: { profile: CachedProfile; expiresAt: number }) {
  entries.delete(id);
  entries.set(id, entry);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (!oldest) break;
    entries.delete(oldest);
  }
}

export function readCustomerAuthCache(userId: string): CachedProfile | null {
  const id = String(userId || '');
  const hit = entries.get(id);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    entries.delete(id);
    return null;
  }
  touch(id, hit);
  return hit.profile;
}

export function writeCustomerAuthCache(userId: string, profile: CachedProfile): void {
  const id = String(userId || '');
  if (!id || !profile) return;
  touch(id, { profile, expiresAt: Date.now() + TTL_MS });
}

export function invalidateCustomerAuthCache(userId: string): void {
  if (userId) entries.delete(String(userId));
}

export function clearCustomerAuthCache(): void {
  entries.clear();
}
