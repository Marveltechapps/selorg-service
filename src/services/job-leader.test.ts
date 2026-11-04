import { claimJobLeader, renewJobLeader } from './job-leader';

function fakeRedis(state: { value: string | null } = { value: null }) {
  return {
    set: jest.fn(async (_k: string, value: string, _ex: 'EX', _seconds: number, nx: 'NX') => {
      if (nx === 'NX' && state.value != null) return null;
      state.value = value;
      return 'OK';
    }),
    get: jest.fn(async () => state.value),
    expire: jest.fn(async () => 1),
  };
}

describe('job leader lock', () => {
  it('lets the first process own scheduled jobs', async () => {
    const redis = fakeRedis();
    await expect(claimJobLeader(redis, 'pid-1')).resolves.toBe(true);
    expect(redis.set).toHaveBeenCalledWith('selorg:jobs:leader', 'pid-1', 'EX', 30, 'NX');
  });

  it('refuses a second process while the lock is held', async () => {
    const redis = fakeRedis({ value: 'pid-1' });
    await expect(claimJobLeader(redis, 'pid-2')).resolves.toBe(false);
  });

  it('renews when the same process already owns the lock', async () => {
    const redis = fakeRedis({ value: 'pid-1' });
    await expect(claimJobLeader(redis, 'pid-1')).resolves.toBe(true);
    expect(redis.expire).toHaveBeenCalled();
  });

  it('still runs jobs when Redis is not configured', async () => {
    await expect(claimJobLeader(null, 'pid-1')).resolves.toBe(true);
  });

  it('fails closed when Redis is configured but errors', async () => {
    const redis = {
      set: jest.fn(async () => {
        throw new Error('redis down');
      }),
      get: jest.fn(async () => null),
      expire: jest.fn(async () => 1),
    };
    await expect(claimJobLeader(redis, 'pid-1')).resolves.toBe(false);
  });

  it('renews only while this process still owns the lock', async () => {
    const redis = fakeRedis({ value: 'pid-1' });
    await expect(renewJobLeader(redis, 'pid-1')).resolves.toBe(true);
    await expect(renewJobLeader(redis, 'pid-2')).resolves.toBe(false);
  });
});
