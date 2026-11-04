import { sanitizeServerId, summarizeConnectionPools } from './mongoose';

describe('summarizeConnectionPools', () => {
  it('sums per-server pools and exposes max wait / perServer detail', () => {
    const stats = summarizeConnectionPools(
      [
        {
          description: 'primary.example.com:27017',
          type: 'RSPrimary',
          pool: {
            currentCheckedOutCount: 64,
            availableConnectionCount: 0,
            pendingConnectionCount: 1,
            waitQueueSize: 300,
            totalConnectionCount: 64,
            options: { maxPoolSize: 64 },
          },
        },
        {
          description: 'secondary.example.com:27017',
          type: 'RSSecondary',
          pool: {
            currentCheckedOutCount: 1,
            availableConnectionCount: 4,
            pendingConnectionCount: 0,
            waitQueueSize: 0,
            options: { maxPoolSize: 64 },
          },
        },
        {
          description: 'secondary2.example.com:27017',
          type: 'RSSecondary',
          pool: {
            currentCheckedOutCount: 0,
            availableConnectionCount: 10,
            pendingConnectionCount: 0,
            waitQueueSize: 6,
            options: { maxPoolSize: 64 },
          },
        },
      ],
      64,
    );

    expect(stats.metricsAvailable).toBe(true);
    expect(stats.servers).toBe(3);
    expect(stats.activeConnections).toBe(65);
    expect(stats.waitingRequests).toBe(306);
    expect(stats.maxWaitingRequests).toBe(300);
    expect(stats.maxCheckedOutPerServer).toBe(64);
    expect(stats.maxPoolSize).toBe(192);
    expect(stats.perServer).toHaveLength(3);
    expect(stats.perServer[0]).toMatchObject({
      serverId: 'primary.example.com:27017',
      serverType: 'RSPrimary',
      waitQueueSize: 300,
      currentCheckedOutCount: 64,
    });
    expect(stats.note).toMatch(/SUM of per-server waitQueueSize/i);
  });

  it('does not report a zero pool as measured when the driver objects are missing', () => {
    const stats = summarizeConnectionPools(undefined, 64);
    expect(stats.metricsAvailable).toBe(false);
    expect(stats.activeConnections).toBe(0);
    expect(stats.idleConnections).toBe(0);
    expect(stats.maxPoolSize).toBe(64);
    expect(stats.status).toBe('UNKNOWN');
    expect(stats.perServer).toEqual([]);
    expect(stats.maxWaitingRequests).toBe(0);
  });

  it('skips servers missing pool metrics', () => {
    const stats = summarizeConnectionPools(
      [{ description: 'ghost', pool: null }, { pool: { currentCheckedOutCount: 2, waitQueueSize: 1, options: { maxPoolSize: 64 } } }],
      64,
    );
    expect(stats.servers).toBe(1);
    expect(stats.waitingRequests).toBe(1);
    expect(stats.maxWaitingRequests).toBe(1);
  });
});

describe('sanitizeServerId', () => {
  it('strips credentials from URI-like strings', () => {
    expect(sanitizeServerId('mongodb://user:secret@host.example:27017', 0)).toBe('host.example:27017');
  });

  it('falls back to opaque index when empty', () => {
    expect(sanitizeServerId('', 3)).toBe('server-3');
  });
});
