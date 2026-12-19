import type { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { isRedisConfigured } from '../database/redis';
import { getBrand } from '../config/brand';
import { logger } from '../utils/logger';

type AdapterFactory = ReturnType<typeof createAdapter>;

let loading: Promise<AdapterFactory | null> | null = null;
let attachedCount = 0;
let pubClient: Redis | null = null;
let subClient: Redis | null = null;

function openClient(): Redis {
  const url = String(process.env.REDIS_URL || '').trim();
  const options = {
    maxRetriesPerRequest: null as null,
    connectTimeout: 5000,
    retryStrategy(times: number) {
      if (times > 8) return null;
      return Math.min(times * 200, 2000);
    },
  };
  const client = url
    ? new Redis(url, options)
    : new Redis({
        host: process.env.REDIS_HOST || 'localhost',
        port: Number(process.env.REDIS_PORT) || 6379,
        password: process.env.REDIS_PASSWORD || undefined,
        ...options,
      });
  client.on('error', (err) => {
    logger.warn('[socket-adapter] redis error', { error: err.message });
  });
  return client;
}

function whenReady(client: Redis): Promise<void> {
  if (client.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket adapter redis connect timeout')), 5000);
    client.once('ready', () => {
      clearTimeout(timer);
      resolve();
    });
    client.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function loadAdapter(): Promise<AdapterFactory | null> {
  if (!isRedisConfigured()) return null;
  const pub = openClient();
  const sub = pub.duplicate();
  try {
    await Promise.all([whenReady(pub), whenReady(sub)]);
    pubClient = pub;
    subClient = sub;
    logger.info('[socket-adapter] redis pub/sub ready (shared across Socket.IO servers)');
    // Brand channel: Selorg keeps the library default ('socket.io'); other brands
    // use their own channel so events can never fan out across brands.
    const channel = getBrand().infrastructure.socketIoChannel;
    return channel === 'socket.io' ? createAdapter(pub, sub) : createAdapter(pub, sub, { key: channel });
  } catch (err) {
    pub.disconnect();
    sub.disconnect();
    throw err;
  }
}

/** Shared factory — one pub/sub pair for all Socket.IO servers in this process. */
export async function ensureSocketAdapter(): Promise<AdapterFactory | null> {
  if (!isRedisConfigured()) return null;
  if (!loading) {
    loading = loadAdapter().catch((err) => {
      logger.warn('[socket-adapter] local adapter remains in use', { error: (err as Error).message });
      loading = null;
      return null;
    });
  }
  return loading;
}

export function isSocketAdapterAttached(): boolean {
  return attachedCount > 0;
}

/**
 * Share Socket.IO rooms across API instances. Without this, a rider connected
 * to instance B never sees an order event emitted on instance A.
 * If Redis is down, the process keeps the local adapter and logs the miss.
 */
export function attachSocketAdapter(server: Server): void {
  if (!isRedisConfigured()) return;
  void ensureSocketAdapter().then((factory) => {
    if (!factory) return;
    server.adapter(factory);
    attachedCount += 1;
    logger.info('[socket-adapter] attached', { attachedCount });
  });
}

export async function closeSocketAdapterClients(): Promise<void> {
  attachedCount = 0;
  loading = null;
  const pub = pubClient;
  const sub = subClient;
  pubClient = null;
  subClient = null;
  await Promise.allSettled([
    pub ? pub.quit().catch(() => pub.disconnect()) : Promise.resolve(),
    sub ? sub.quit().catch(() => sub.disconnect()) : Promise.resolve(),
  ]);
}
