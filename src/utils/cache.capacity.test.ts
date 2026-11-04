import { cacheService } from './cache';

describe('cache capacity', () => {
  it('coalesces concurrent misses onto one loader', async () => {
    let calls = 0;
    const key = `stampede:${Date.now()}`;
    const loader = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ok: true };
    };
    const [a, b, c] = await Promise.all([
      cacheService.singleFlight(key, loader),
      cacheService.singleFlight(key, loader),
      cacheService.singleFlight(key, loader),
    ]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it('drops expired memory entries and stays within the key cap', async () => {
    const prefix = `cap:${Date.now()}:`;
    await cacheService.set(`${prefix}expired`, { n: 1 }, 0);
    // ttl 0 is stored with expiresAt null (no expiry). Use a 1ms ttl via direct path:
    await cacheService.set(`${prefix}soon`, { n: 2 }, 0.001);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await cacheService.get(`${prefix}soon`)).toBeNull();

    const before = cacheService.memorySize();
    const extra = 50;
    for (let i = 0; i < extra; i += 1) {
      await cacheService.set(`${prefix}${i}`, { i }, 30);
    }
    expect(cacheService.memorySize()).toBeGreaterThanOrEqual(before);
    expect(cacheService.memorySize()).toBeLessThanOrEqual(4_000);
  });
});
