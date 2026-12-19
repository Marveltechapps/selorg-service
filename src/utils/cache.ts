import { getRedisClient, isRedisConfigured, prefixedScanPattern, stripRedisKeyPrefix } from '../database/redis';
import { isPerfInstrumentationEnabled } from '../observability/perf.config';
import { recordRedisCommand } from '../observability/redis-metrics';
import { logger } from './logger';

const MEMORY_MAX_KEYS = Math.min(
  50_000,
  Math.max(200, Number(process.env.CACHE_MEMORY_MAX_KEYS) || 4_000),
);

/** Bounded in-memory TTL store. Expired and least-recently-used keys are dropped. */
function createMemoryStore() {
  const store = new Map<string, { value: unknown; expiresAt: number | null }>();

  const sweepExpired = () => {
    const now = Date.now();
    for (const [key, entry] of store) {
      if (entry.expiresAt && now > entry.expiresAt) store.delete(key);
    }
  };

  const touch = (key: string, entry: { value: unknown; expiresAt: number | null }) => {
    store.delete(key);
    store.set(key, entry);
  };

  return {
    size: () => store.size,
    sweepExpired,
    get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && Date.now() > entry.expiresAt) {
        store.delete(key);
        return null;
      }
      touch(key, entry);
      return entry.value;
    },
    set(key: string, value: unknown, ttlSeconds?: number) {
      const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
      store.delete(key);
      store.set(key, { value, expiresAt });
      while (store.size > MEMORY_MAX_KEYS) {
        const oldest = store.keys().next().value;
        if (!oldest) break;
        store.delete(oldest);
      }
    },
    del(key: string) {
      store.delete(key);
    },
    keys(pattern: string) {
      sweepExpired();
      const regex = pattern.replace(/\*/g, '.*').replace(/\?/g, '.');
      const re = new RegExp(`^${regex}$`);
      return [...store.keys()].filter((k) => re.test(k));
    },
  };
}

/**
 * Cache service: prefers Redis when configured/available, otherwise in-memory TTL.
 * Safe fallback when Redis is down — never throws to callers.
 */
class CacheService {
  private memory = createMemoryStore();
  private inflight = new Map<string, Promise<unknown>>();
  private writesSinceSweep = 0;

  /** One loader for many concurrent misses. A failed load is not cached. */
  async singleFlight<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const pending = loader().finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, pending);
    return pending;
  }

  /**
   * Cache-aside with stampede protection. `null` is not stored, so a failed
   * lookup can be retried. Arrays and objects are stored as-is.
   */
  async getOrLoad<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T> {
    if (ttlSeconds > 0) {
      const hit = await this.get<T>(key);
      if (hit != null) return hit;
    }
    const value = await this.singleFlight(`load:${key}`, loader);
    if (ttlSeconds > 0 && value != null) {
      await this.set(key, value, ttlSeconds);
    }
    return value;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    if (isRedisConfigured()) {
      const redis = getRedisClient();
      if (redis) {
        const track = isPerfInstrumentationEnabled();
        const t0 = track ? Date.now() : 0;
        try {
          if (redis.status === 'wait' || redis.status === 'end') {
            await redis.connect().catch(() => undefined);
          } else if (redis.status !== 'ready') {
            await new Promise<void>((resolve) => {
              if (redis.status === 'ready') return resolve();
              const timer = setTimeout(resolve, 150);
              redis.once('ready', () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
          if (redis.status !== 'ready') return (this.memory.get(key) as T) ?? null;
          const raw = await redis.get(key);
          if (track) recordRedisCommand('get', Date.now() - t0, raw != null ? 'hit' : 'miss');
          if (raw != null) {
            try {
              return JSON.parse(raw) as T;
            } catch {
              return raw as unknown as T;
            }
          }
          return null;
        } catch (err) {
          if (track) recordRedisCommand('get', Date.now() - t0, 'error');
          logger.debug('Cache Redis get fallback to memory', { key, error: (err as Error).message });
        }
      }
    }
    return (this.memory.get(key) as T) ?? null;
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    this.memory.set(key, value, ttlSeconds);
    this.writesSinceSweep += 1;
    if (this.writesSinceSweep >= 200) {
      this.writesSinceSweep = 0;
      this.memory.sweepExpired();
    }
    if (!isRedisConfigured()) return;
    const redis = getRedisClient();
    if (!redis) return;
    try {
      if (redis.status === 'wait' || redis.status === 'end') {
        await redis.connect().catch(() => undefined);
      }
      if (redis.status !== 'ready') return;
      const payload = JSON.stringify(value);
      if (ttlSeconds && ttlSeconds > 0) {
        await redis.set(key, payload, 'EX', ttlSeconds);
      } else {
        await redis.set(key, payload);
      }
    } catch (err) {
      logger.debug('Cache Redis set failed; memory retained', { key, error: (err as Error).message });
    }
  }

  private async ensureRedisReady(redis: NonNullable<ReturnType<typeof getRedisClient>>): Promise<boolean> {
    try {
      if (redis.status === 'wait' || redis.status === 'end') {
        await redis.connect().catch(() => undefined);
      }
      return redis.status === 'ready';
    } catch {
      return false;
    }
  }

  async del(key: string): Promise<void> {
    this.memory.del(key);
    if (!isRedisConfigured()) return;
    const redis = getRedisClient();
    if (!redis) return;
    try {
      if (!(await this.ensureRedisReady(redis))) return;
      await redis.del(key);
    } catch (err) {
      logger.debug('Cache Redis del failed', { key, error: (err as Error).message });
    }
  }

  async delPattern(pattern: string): Promise<number> {
    const memKeys = this.memory.keys(pattern);
    memKeys.forEach((k) => this.memory.del(k));
    let redisDeleted = 0;
    if (isRedisConfigured()) {
      const redis = getRedisClient();
      if (redis) {
        try {
          if (!(await this.ensureRedisReady(redis))) return memKeys.length;
          // SCAN-based delete to avoid KEYS on large DBs; bound iterations.
          let cursor = '0';
          let scanned = 0;
          const maxKeys = Math.min(50_000, Math.max(100, Number(process.env.CACHE_DEL_PATTERN_MAX) || 10_000));
          do {
            const [next, rawKeys] = await redis.scan(cursor, 'MATCH', prefixedScanPattern(pattern), 'COUNT', 100);
            cursor = next;
            // SCAN returns prefixed names; DEL re-applies the client keyPrefix, so strip it first.
            const keys = rawKeys.map(stripRedisKeyPrefix);
            if (keys.length) {
              redisDeleted += await redis.del(...keys);
              scanned += keys.length;
            }
            if (scanned >= maxKeys) break;
          } while (cursor !== '0');
        } catch (err) {
          logger.debug('Cache Redis delPattern failed', { pattern, error: (err as Error).message });
        }
      }
    }
    return Math.max(memKeys.length, redisDeleted);
  }

  async invalidateNamespace(namespace: string): Promise<number> {
    return this.delPattern(`${namespace}:*`);
  }

  /** Process-local key count. Used by capacity tests; Redis may hold more. */
  memorySize(): number {
    return this.memory.size();
  }
}

export const cacheService = new CacheService();
export default cacheService;

/** Catalog cache key helpers (shared by products/categories). */
export const CatalogCacheKeys = {
  categoriesList: 'catalog:categories:list',
  bannersList: 'catalog:banners:list',
  homeShared: 'catalog:home:shared',
  trending: 'catalog:search:trending',
  searchPrefix: 'catalog:search:q:',
  searchPattern: 'catalog:search:*',
} as const;

export async function invalidateCatalogCaches(): Promise<void> {
  await Promise.all([
    cacheService.del(CatalogCacheKeys.categoriesList),
    cacheService.del(CatalogCacheKeys.bannersList),
    cacheService.del(CatalogCacheKeys.homeShared),
    cacheService.del(CatalogCacheKeys.trending),
    cacheService.delPattern(CatalogCacheKeys.searchPattern),
  ]);
}

logger.debug('Cache service ready (Redis when configured, else in-memory)');
