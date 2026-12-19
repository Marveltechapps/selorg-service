import Redis from 'ioredis';
import { logger } from '../utils/logger';
import { getBrand } from '../config/brand';

/**
 * Brand key prefix applied by ioredis to every key of the shared client
 * (Selorg: '' — keys are unchanged; Sodakku: 'sodakku:'). Defence in depth only:
 * each brand must still use its own Redis deployment.
 */
export function redisKeyPrefix(): string {
  return getBrand().infrastructure.redisKeyPrefix;
}

/**
 * ioredis does not prefix SCAN/KEYS MATCH patterns and returns full (prefixed)
 * key names. Use these two helpers around every SCAN so callers keep working
 * with logical (unprefixed) keys.
 */
export function prefixedScanPattern(pattern: string): string {
  return `${redisKeyPrefix()}${pattern}`;
}

export function stripRedisKeyPrefix(key: string): string {
  const prefix = redisKeyPrefix();
  return prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

function isRedisDisabled(): boolean {
  const v = String(process.env.DISABLE_REDIS || '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

export function isRedisConfigured(): boolean {
  if (isRedisDisabled()) return false;
  if (String(process.env.REDIS_URL || '').trim()) return true;
  const enabled = String(process.env.REDIS_ENABLED || '').trim().toLowerCase();
  return enabled === 'true' || enabled === '1' || enabled === 'yes';
}

let skippedLogEmitted = false;
function logRedisSkippedOnce() {
  if (skippedLogEmitted) return;
  skippedLogEmitted = true;
  if (isRedisDisabled()) {
    logger.info('[redis] disabled via DISABLE_REDIS');
  } else {
    logger.info('[redis] not configured (set REDIS_URL or REDIS_ENABLED=true); in-memory fallbacks active');
  }
}

let client: Redis | null = null;
let warmPromise: Promise<void> | null = null;

export function getRedisClient(): Redis | null {
  if (!isRedisConfigured()) {
    logRedisSkippedOnce();
    return null;
  }
  if (client) return client;

  const url = String(process.env.REDIS_URL || '').trim();
  // Queue briefly while the socket reconnects. enableOfflineQueue:false throws
  // "Stream isn't writeable" on every command during that window, and a spike
  // then misses cache and stampedes Mongo. commandTimeout stops a dead Redis
  // from holding the request. retryStrategy caps reconnect attempts.
  const keyPrefix = redisKeyPrefix();
  const options = {
    ...(keyPrefix ? { keyPrefix } : {}),
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    commandTimeout: 2000,
    connectTimeout: 2000,
    keepAlive: 10_000,
    retryStrategy(times: number) {
      // Cap reconnect storms; after 8 attempts the client stays down until next warm/get.
      if (times > 8) return null;
      return Math.min(times * 100, 1000);
    },
  };

  client = url
    ? new Redis(url, options)
    : new Redis({
        host: process.env.REDIS_HOST || 'localhost',
        port: Number(process.env.REDIS_PORT) || 6379,
        password: process.env.REDIS_PASSWORD || undefined,
        ...options,
      });

  let lastErrorLog = 0;
  client.on('error', (err) => {
    const now = Date.now();
    if (now - lastErrorLog < 15000) return;
    lastErrorLog = now;
    logger.warn(`[redis] ${err.message} (Redis unavailable; using in-memory fallbacks)`);
  });
  client.on('connect', () => logger.info('[redis] connected'));

  return client;
}

/** Eagerly open the Redis socket so readiness can fail closed before traffic. */
export async function warmRedisConnection(): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis) return false;
  if (!warmPromise) {
    warmPromise = (async () => {
      if (redis.status === 'wait' || redis.status === 'close' || redis.status === 'end') {
        await redis.connect();
      } else if (redis.status !== 'ready') {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('redis warm timeout')), 5000);
          redis.once('ready', () => {
            clearTimeout(timer);
            resolve();
          });
          redis.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      }
      await redis.ping();
    })().catch((err) => {
      warmPromise = null;
      throw err;
    });
  }
  try {
    await warmPromise;
    return true;
  } catch (err) {
    logger.warn('[redis] warm connect failed', { error: (err as Error).message });
    return false;
  }
}

export async function pingRedis(): Promise<'ok' | 'error' | 'skipped'> {
  if (!isRedisConfigured()) return 'skipped';
  const redis = getRedisClient();
  if (!redis) return 'skipped';
  try {
    const pong = await redis.ping();
    return pong === 'PONG' ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

export async function quitRedis(): Promise<void> {
  if (!client) return;
  const closing = client;
  client = null;
  warmPromise = null;
  try {
    await closing.quit();
  } catch {
    try {
      closing.disconnect();
    } catch {
      // ignore
    }
  }
}
