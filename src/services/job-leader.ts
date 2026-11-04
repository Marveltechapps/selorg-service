/**
 * Only one process should run scheduled jobs. A second API or worker
 * loses the Redis lock and skips them. Without Redis, this process runs
 * the jobs so a single-box deploy keeps working.
 *
 * The lock TTL is short on purpose. The holder must renew while jobs run;
 * otherwise a crashed process would block reconciliation forever, and a
 * healthy process that never renews would hand the lock to a peer mid-run.
 *
 * When Redis is configured but unreachable, claim fails closed so multiple
 * API hosts cannot all start reconciliation / offer sweepers at once.
 *
 * Renew/release use ownership checks (fencing) so a late renew after TTL
 * expiry cannot steal another process's lock.
 */
export type LeaderRedis = {
  set: (key: string, value: string, ex: 'EX', seconds: number, nx: 'NX') => Promise<string | null>;
  get: (key: string) => Promise<string | null>;
  expire: (key: string, seconds: number) => Promise<number>;
  del?: (key: string) => Promise<number>;
  eval?: (script: string, numKeys: number, ...args: (string | number)[]) => Promise<unknown>;
};

export const JOB_LEADER_KEY = 'selorg:jobs:leader';
export const JOB_LEADER_TTL_SECONDS = 30;

/** Renew only if the key still equals ownerId (atomic fencing). */
const RENEW_IF_OWNER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

/** Delete only if still owned (atomic release). */
const RELEASE_IF_OWNER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export async function claimJobLeader(redis: LeaderRedis | null, ownerId: string): Promise<boolean> {
  if (!redis) return true;
  try {
    const result = await redis.set(JOB_LEADER_KEY, ownerId, 'EX', JOB_LEADER_TTL_SECONDS, 'NX');
    if (result === 'OK') return true;
    // Already ours (restart race / clock): renew and keep leadership.
    const current = await redis.get(JOB_LEADER_KEY);
    if (current === ownerId) {
      await renewJobLeader(redis, ownerId);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Best-effort release so a restarting worker does not wait for TTL expiry. */
export async function releaseJobLeader(redis: LeaderRedis | null, ownerId: string): Promise<void> {
  if (!redis) return;
  try {
    if (typeof redis.eval === 'function') {
      await redis.eval(RELEASE_IF_OWNER_LUA, 1, JOB_LEADER_KEY, ownerId);
      return;
    }
    if (!redis.del) return;
    const current = await redis.get(JOB_LEADER_KEY);
    if (current === ownerId) await redis.del(JOB_LEADER_KEY);
  } catch {
    // Ignore — TTL will expire the lock.
  }
}

export async function renewJobLeader(redis: LeaderRedis | null, ownerId: string): Promise<boolean> {
  if (!redis) return true;
  try {
    if (typeof redis.eval === 'function') {
      const result = await redis.eval(RENEW_IF_OWNER_LUA, 1, JOB_LEADER_KEY, ownerId, JOB_LEADER_TTL_SECONDS);
      return Number(result) === 1;
    }
    const current = await redis.get(JOB_LEADER_KEY);
    if (current !== ownerId) return false;
    await redis.expire(JOB_LEADER_KEY, JOB_LEADER_TTL_SECONDS);
    return true;
  } catch {
    return false;
  }
}
