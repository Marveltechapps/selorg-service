/**
 * Redis brand isolation: Selorg keeps its historical (unprefixed) key space;
 * Sodakku keys are prefixed, and SCAN helpers round-trip logical keys.
 * Clients use lazyConnect, so no Redis server is needed.
 */
const originalEnv = { ...process.env };

async function loadRedis(brand: string | undefined) {
  process.env = { ...originalEnv };
  delete process.env.DISABLE_REDIS;
  process.env.REDIS_URL = 'redis://127.0.0.1:6399';
  if (brand === undefined) delete process.env.APP_BRAND;
  else process.env.APP_BRAND = brand;
  jest.resetModules();
  return import('./redis');
}

afterEach(async () => {
  const mod = await import('./redis');
  const client = mod.getRedisClient();
  client?.disconnect();
  process.env = { ...originalEnv };
  jest.resetModules();
});

describe('Selorg Redis key space is unchanged', () => {
  it.each([[undefined], ['selorg']])('APP_BRAND=%s → no keyPrefix', async (brand) => {
    const redis = await loadRedis(brand);
    expect(redis.redisKeyPrefix()).toBe('');
    expect(redis.getRedisClient()?.options.keyPrefix ?? '').toBe('');
    expect(redis.prefixedScanPattern('rider:pos:*')).toBe('rider:pos:*');
    expect(redis.stripRedisKeyPrefix('rider:pos:42')).toBe('rider:pos:42');
  });
});

describe('Sodakku Redis keys are namespaced', () => {
  it('applies the sodakku: prefix to every key and SCAN pattern', async () => {
    const redis = await loadRedis('sodakku');
    expect(redis.redisKeyPrefix()).toBe('sodakku:');
    expect(redis.getRedisClient()?.options.keyPrefix).toBe('sodakku:');
    expect(redis.prefixedScanPattern('rider:pos:*')).toBe('sodakku:rider:pos:*');
    expect(redis.stripRedisKeyPrefix('sodakku:rider:pos:42')).toBe('rider:pos:42');
    // A Selorg key that somehow appears is not silently treated as a Sodakku key.
    expect(redis.stripRedisKeyPrefix('rider:pos:42')).toBe('rider:pos:42');
  });
});

export {};
