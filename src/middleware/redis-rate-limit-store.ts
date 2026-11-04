import crypto from 'crypto';
import type { Request } from 'express';
import { MemoryStore } from 'express-rate-limit';
import type Redis from 'ioredis';

type HitCount = { totalHits: number; resetTime: Date };

/** One Redis RTT: INCR + conditional PEXPIRE + PTTL. */
const INCR_WINDOW_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {n, ttl}
`;

/**
 * Fixed-window counter in Redis so every API instance shares one limit.
 * Falls back to the in-process store when Redis errors, so a cache outage
 * does not open the gate or take the API down.
 */
export class RedisWindowStore {
  private memory = new MemoryStore();
  prefix = 'rl:';
  windowMs = 900_000;

  constructor(
    private redis: Redis,
    windowMs: number,
  ) {
    this.windowMs = windowMs;
  }

  init(options: { windowMs: number }): void {
    this.windowMs = options.windowMs;
    this.memory.init(options as never);
  }

  async increment(key: string): Promise<HitCount> {
    const redisKey = `${this.prefix}${key}`;
    try {
      const result = (await this.redis.eval(INCR_WINDOW_LUA, 1, redisKey, String(this.windowMs))) as [number, number];
      const hits = Number(result?.[0] || 0);
      const ttl = Number(result?.[1] || -1);
      return { totalHits: hits, resetTime: new Date(Date.now() + (ttl > 0 ? ttl : this.windowMs)) };
    } catch {
      const client = await this.memory.increment(key);
      return {
        totalHits: client.totalHits,
        resetTime: client.resetTime ?? new Date(Date.now() + this.windowMs),
      };
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await this.redis.decr(`${this.prefix}${key}`);
    } catch {
      await this.memory.decrement(key);
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await this.redis.del(`${this.prefix}${key}`);
    } catch {
      await this.memory.resetKey(key);
    }
  }
}

/** One budget per signed-in token. Anonymous traffic stays per client IP. */
export function rateLimitKey(req: Request): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.length > 20) {
    const digest = crypto.createHash('sha256').update(auth).digest('hex').slice(0, 24);
    return `t:${digest}`;
  }
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (ip.includes(':')) return `ip:${ip.split(':').slice(0, 4).join(':')}`;
  return `ip:${ip}`;
}
