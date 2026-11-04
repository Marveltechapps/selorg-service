/**
 * Phase 19 — negative blocklist memo must skip Redis on repeat "not revoked"
 * checks, clear on remember/revoke, and never confuse tokens.
 */
const redisGet = jest.fn(async () => null);
const redisTtl = jest.fn(async () => 60);
const redisSet = jest.fn(async () => 'OK');
const redisClient = { get: redisGet, ttl: redisTtl, set: redisSet };

jest.mock('../database/redis', () => ({
  getRedisClient: () => redisClient,
}));

import { tokenBlocklist } from './auth';

describe('tokenBlocklist negative memo', () => {
  beforeEach(() => {
    redisGet.mockClear();
    redisTtl.mockClear();
    redisSet.mockClear();
    redisGet.mockResolvedValue(null);
  });

  it('hits Redis once for a clear token, then serves negative memo', async () => {
    const token = `clear-${Date.now()}-${Math.random()}`;
    await expect(tokenBlocklist.has(token)).resolves.toBe(false);
    await expect(tokenBlocklist.has(token)).resolves.toBe(false);
    expect(redisGet).toHaveBeenCalledTimes(1);
  });

  it('remember() clears negative memo so revoke is immediate on this process', async () => {
    const token = `revoked-${Date.now()}-${Math.random()}`;
    await expect(tokenBlocklist.has(token)).resolves.toBe(false);
    redisGet.mockClear();
    tokenBlocklist.remember(token, Math.floor(Date.now() / 1000) + 3600);
    await expect(tokenBlocklist.has(token)).resolves.toBe(true);
    expect(redisGet).not.toHaveBeenCalled();
  });
});
