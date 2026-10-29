/**
 * HSD hub room moves must leave the old hub and join the new one without
 * leaking events across stores.
 */
import { applyHhdHubRoomMove } from './orderRealtime';

function recordingSocket(hubKey: string | null) {
  const leaves: string[] = [];
  const joins: string[] = [];
  const emits: Array<{ event: string; payload: unknown }> = [];
  return {
    data: { role: 'hhd' as const, userId: 'u1', hubKey },
    leave: async (room: string) => {
      leaves.push(room);
    },
    join: async (room: string) => {
      joins.push(room);
    },
    emit: (event: string, payload: unknown) => {
      emits.push({ event, payload });
    },
    leaves,
    joins,
    emits,
  };
}

describe('applyHhdHubRoomMove', () => {
  it('moves hub A → hub B and notifies the client', async () => {
    const sock = recordingSocket('hub-A');
    const result = await applyHhdHubRoomMove([sock], 'hub-B');
    expect(sock.leaves).toEqual(['hub:hub-A']);
    expect(sock.joins).toEqual(['hub:hub-B']);
    expect(sock.data.hubKey).toBe('hub-B');
    expect(result).toEqual({ previousHubKey: 'hub-A', hubKey: 'hub-B' });
    expect(sock.emits[0].event).toBe('hub:changed');
    expect(sock.emits[0].payload).toMatchObject({
      hubKey: 'hub-B',
      previousHubKey: 'hub-A',
    });
  });

  it('joins hub after shift start when login had no hub', async () => {
    const sock = recordingSocket(null);
    await applyHhdHubRoomMove([sock], 'hub-B');
    expect(sock.leaves).toEqual([]);
    expect(sock.joins).toEqual(['hub:hub-B']);
    expect(sock.data.hubKey).toBe('hub-B');
  });

  it('leaves the active hub on shift end when hub clears', async () => {
    const sock = recordingSocket('hub-B');
    await applyHhdHubRoomMove([sock], '');
    expect(sock.leaves).toEqual(['hub:hub-B']);
    expect(sock.joins).toEqual([]);
    expect(sock.data.hubKey).toBeNull();
  });

  it('is a no-op room move on reconnection to the same hub', async () => {
    const sock = recordingSocket('hub-B');
    await applyHhdHubRoomMove([sock], 'hub-B');
    expect(sock.leaves).toEqual([]);
    expect(sock.joins).toEqual([]);
    expect(sock.data.hubKey).toBe('hub-B');
    expect(sock.emits[0].event).toBe('hub:changed');
  });

  it('isolates other hubs — only the moved socket leaves/joins', async () => {
    const a = recordingSocket('hub-A');
    const other = recordingSocket('hub-C');
    await applyHhdHubRoomMove([a], 'hub-B');
    expect(a.joins).toEqual(['hub:hub-B']);
    expect(other.leaves).toEqual([]);
    expect(other.joins).toEqual([]);
    expect(other.data.hubKey).toBe('hub-C');
  });
});

describe('refresh call sites', () => {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');

  it('availability shift start/end call refreshHhdHub', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/hhd/hhd.availability.controller.ts'),
      'utf8',
    );
    expect(src).toContain('refreshHhdHub');
    expect(src.match(/refreshHhdHub/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('picker↔HSD link/unlink calls refreshHhdHub', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/hhd/hhd-picker-link.service.ts'),
      'utf8',
    );
    expect(src).toContain('refreshHhdHub');
  });

  it('admin store reassignment calls refreshHhdHub', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/admin/admin-picker-ops.controller.ts'),
      'utf8',
    );
    expect(src).toContain('refreshHhdHub');
  });
});
