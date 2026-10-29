/**
 * HSD hub room moves must leave the old hub and join the new one without
 * leaking events across stores. Picker shift writes refresh the linked operator.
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
    expect(sock.emits).toHaveLength(1);
    expect(sock.emits[0].event).toBe('hub:changed');
  });

  it('leaves the active hub on shift end when hub clears', async () => {
    const sock = recordingSocket('hub-B');
    await applyHhdHubRoomMove([sock], '');
    expect(sock.leaves).toEqual(['hub:hub-B']);
    expect(sock.joins).toEqual([]);
    expect(sock.data.hubKey).toBeNull();
    expect(sock.emits).toHaveLength(1);
  });

  it('skips hub:changed when reconnecting to the same hub', async () => {
    const sock = recordingSocket('hub-B');
    await applyHhdHubRoomMove([sock], 'hub-B');
    expect(sock.leaves).toEqual([]);
    expect(sock.joins).toEqual([]);
    expect(sock.data.hubKey).toBe('hub-B');
    expect(sock.emits).toEqual([]);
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

  it('availability controller does not refresh directly (delegates to shift service)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/hhd/hhd.availability.controller.ts'),
      'utf8',
    );
    expect(src).not.toContain('refreshHhdHub');
    expect(src).toContain('startShift');
    expect(src).toContain('endShift');
  });

  it('picker shift start/end and already-STARTED paths refresh the linked hub', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/picker/picker.shift.service.ts'),
      'utf8',
    );
    expect(src).toContain('scheduleAfterPickerShiftChange');
    expect(src).toContain('refreshLinkedHhdHub');
    expect(src).toContain('Idempotent re-start');
    expect((src.match(/refreshLinkedHhdHub\(/g) || []).length).toBeGreaterThanOrEqual(4);
  });

  it('picker app auto-checkout awaits afterPickerShiftChange', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/picker/picker.app.service.ts'),
      'utf8',
    );
    expect(src).toContain('await afterPickerShiftChange');
    expect(src).toContain('auto_shift_end');
  });

  it('legacy picker.service start/end schedule hub refresh', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../modules/picker/picker.service.ts'),
      'utf8',
    );
    expect(src).toContain('scheduleAfterPickerShiftChange');
    expect((src.match(/scheduleAfterPickerShiftChange/g) || []).length).toBeGreaterThanOrEqual(2);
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
