/**
 * In-process Socket.IO proof: refreshHhdHub emits exactly one hub:changed on
 * shift-start (null → hub) and on shift-end (hub → null). No Mongo writes.
 */
import http from 'http';
import { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import {
  __setHhdHubResolverForTests,
  __setHhdIoForTests,
  refreshHhdHub,
} from './orderRealtime';

function onceEvent<T = unknown>(socket: ClientSocket, event: string, ms = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('HSD hub socket integration (in-process)', () => {
  let httpServer: http.Server;
  let io: Server;
  let client: ClientSocket;
  let hub: string | null = null;

  beforeAll(async () => {
    httpServer = http.createServer();
    io = new Server(httpServer, { path: '/hhd-socket.io', transports: ['websocket'] });
    io.on('connection', (socket) => {
      socket.data = { role: 'hhd', userId: 'op-1', hubKey: hub };
      void socket.join('hhd:op-1');
      if (hub) void socket.join(`hub:${hub}`);
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    __setHhdIoForTests(io);
    __setHhdHubResolverForTests(async () => hub || '');

    const { port } = httpServer.address() as AddressInfo;
    client = ioc(`http://127.0.0.1:${port}`, {
      path: '/hhd-socket.io',
      transports: ['websocket'],
      forceNew: true,
    });
    await onceEvent(client, 'connect');
  });

  afterAll(async () => {
    __setHhdHubResolverForTests(null);
    __setHhdIoForTests(null);
    if (client?.connected) client.disconnect();
    client?.close();
    await new Promise<void>((resolve) => {
      io.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  });

  it('shift start: null hub → hub-B emits exactly one hub:changed', async () => {
    hub = 'hub-B';
    const events: unknown[] = [];
    const onChanged = (payload: unknown) => {
      events.push(payload);
    };
    client.on('hub:changed', onChanged);
    const first = onceEvent<{ hubKey: string | null; previousHubKey: string | null }>(client, 'hub:changed');
    await refreshHhdHub('op-1');
    const payload = await first;
    // Allow a short window for a duplicate that must not arrive.
    await new Promise((r) => setTimeout(r, 150));
    client.off('hub:changed', onChanged);
    expect(events).toHaveLength(1);
    expect(payload).toMatchObject({ hubKey: 'hub-B', previousHubKey: null });
  });

  it('idempotent refresh to the same hub emits nothing', async () => {
    hub = 'hub-B';
    const events: unknown[] = [];
    const onChanged = (payload: unknown) => {
      events.push(payload);
    };
    client.on('hub:changed', onChanged);
    await refreshHhdHub('op-1');
    await new Promise((r) => setTimeout(r, 150));
    client.off('hub:changed', onChanged);
    expect(events).toHaveLength(0);
  });

  it('shift end: hub-B → cleared emits exactly one hub:changed', async () => {
    hub = '';
    const events: unknown[] = [];
    const onChanged = (payload: unknown) => {
      events.push(payload);
    };
    client.on('hub:changed', onChanged);
    const first = onceEvent<{ hubKey: string | null; previousHubKey: string | null }>(client, 'hub:changed');
    await refreshHhdHub('op-1');
    const payload = await first;
    await new Promise((r) => setTimeout(r, 150));
    client.off('hub:changed', onChanged);
    expect(events).toHaveLength(1);
    expect(payload).toMatchObject({ hubKey: null, previousHubKey: 'hub-B' });
  });
});
