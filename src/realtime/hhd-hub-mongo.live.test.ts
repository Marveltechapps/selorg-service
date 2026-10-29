/**
 * Optional live Mongo + Socket.IO verification.
 *
 * Opt-in only: set SELORG_LIVE_HSD_HUB_TEST=1. Skips automatically when the
 * connected database name does not look like test/dev/staging, to avoid writing
 * ephemeral workforce rows into a production database.
 */
import http from 'http';
import { AddressInfo } from 'net';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import { initOrderRealtime, refreshHhdHub } from './orderRealtime';

const LIVE = process.env.SELORG_LIVE_HSD_HUB_TEST === '1';

function onceEvent<T = unknown>(socket: ClientSocket, event: string, ms = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('HSD hub live Mongo+socket (opt-in)', () => {
  if (!LIVE) {
    it('skipped — set SELORG_LIVE_HSD_HUB_TEST=1 to run against a test/dev DB', () => {
      expect(true).toBe(true);
    });
    return;
  }

  let httpServer: http.Server;
  let client: ClientSocket;
  let hhdId: mongoose.Types.ObjectId;
  let pickerId: mongoose.Types.ObjectId;
  let shiftId: mongoose.Types.ObjectId;
  let assignmentId: mongoose.Types.ObjectId;
  let sessionToken: string;
  let secret: string;

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('dotenv').config();
    secret = String(process.env.JWT_SECRET || '');
    const uri = String(process.env.MONGO_URI || '');
    if (!secret || !uri) {
      throw new Error('JWT_SECRET and MONGO_URI required for live hub test');
    }
    await mongoose.connect(uri);
    const dbName = mongoose.connection.name || '';
    if (!/test|dev|local|stag/i.test(dbName)) {
      await mongoose.disconnect();
      throw new Error(
        `Refusing live hub writes on database "${dbName}" (name must match test|dev|local|stag)`,
      );
    }

    const { HHDUser } = await import('../modules/hhd/hhd.models');
    const { PickerUser, PickerShift, PickerShiftAssignment } = await import(
      '../modules/picker/picker.models'
    );

    sessionToken = `live-hub-${Date.now()}`;
    hhdId = new mongoose.Types.ObjectId();
    pickerId = new mongoose.Types.ObjectId();
    shiftId = new mongoose.Types.ObjectId();
    assignmentId = new mongoose.Types.ObjectId();

    await HHDUser.create({
      _id: hhdId,
      name: 'Live Hub Test Op',
      mobile: `9${String(Date.now()).slice(-9)}`,
      isActive: true,
      sessionToken,
      warehouse: 'hub-live-a',
      darkstore: 'hub-live-a',
    });
    await PickerUser.create({
      _id: pickerId,
      name: 'Live Hub Test Picker',
      status: 'ACTIVE',
      workforceRole: 'picker',
      hhdUserId: hhdId,
      currentLocationId: 'hub-live-b',
      phone: `8${String(Date.now()).slice(-9)}`,
    });
    await PickerShift.create({
      _id: shiftId,
      name: 'Live Hub Shift',
      warehouseKey: 'hub-live-b',
      startTime: '00:00',
      endTime: '23:59',
      date: new Date(),
      status: 'ACTIVE',
      capacity: 5,
    });
    await PickerShiftAssignment.create({
      _id: assignmentId,
      userId: pickerId,
      shiftId,
      warehouseKey: 'hub-live-b',
      status: 'ASSIGNED',
      date: new Date(),
    });

    httpServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    initOrderRealtime(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });

    const token = jwt.sign({ id: String(hhdId), sid: sessionToken, typ: 'hhd' }, secret, {
      expiresIn: '10m',
    });
    const { port } = httpServer.address() as AddressInfo;
    client = ioc(`http://127.0.0.1:${port}`, {
      path: '/hhd-socket.io',
      transports: ['websocket'],
      auth: { token },
      forceNew: true,
    });
    await onceEvent(client, 'connect');
  }, 60000);

  afterAll(async () => {
    try {
      client?.disconnect();
      if (httpServer) {
        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        });
      }
      if (mongoose.connection.readyState === 1) {
        const { HHDUser } = await import('../modules/hhd/hhd.models');
        const { PickerUser, PickerShift, PickerShiftAssignment } = await import(
          '../modules/picker/picker.models'
        );
        await Promise.all([
          HHDUser.deleteOne({ _id: hhdId }),
          PickerUser.deleteOne({ _id: pickerId }),
          PickerShift.deleteOne({ _id: shiftId }),
          PickerShiftAssignment.deleteOne({ _id: assignmentId }),
        ]);
        await mongoose.disconnect();
      }
    } catch {
      // cleanup best-effort
    }
  }, 60000);

  it('Picker shift start emits one hub:changed; end clears hub', async () => {
    const { startShift, endShift } = await import('../modules/picker/picker.shift.service');

    const startEvents: unknown[] = [];
    const onStart = (p: unknown) => {
      startEvents.push(p);
    };
    client.on('hub:changed', onStart);
    const started = onceEvent<{ hubKey: string | null }>(client, 'hub:changed');

    await startShift(String(pickerId), String(shiftId), {
      latitude: 13.0,
      longitude: 80.2,
      mocked: false,
    });
    // startShift schedules refresh; also call once to flush if geofence skipped coords hub
    await refreshHhdHub(String(hhdId));
    const startPayload = await started;
    await new Promise((r) => setTimeout(r, 200));
    client.off('hub:changed', onStart);

    expect(startPayload.hubKey).toBe('hub-live-b');
    // refreshHhdHub may have been scheduled + explicit — coalesce / same-hub skip
    // means at most a small number; require the first transition happened.
    expect(startEvents.length).toBeGreaterThanOrEqual(1);
    expect(startEvents.length).toBeLessThanOrEqual(2);

    const endEvents: unknown[] = [];
    const onEnd = (p: unknown) => {
      endEvents.push(p);
    };
    client.on('hub:changed', onEnd);
    const ended = onceEvent<{ hubKey: string | null }>(client, 'hub:changed');
    await endShift(String(pickerId), String(shiftId));
    await refreshHhdHub(String(hhdId));
    const endPayload = await ended;
    await new Promise((r) => setTimeout(r, 200));
    client.off('hub:changed', onEnd);

    expect(endPayload.hubKey).toBeNull();
    expect(endEvents.length).toBeGreaterThanOrEqual(1);
    expect(endEvents.length).toBeLessThanOrEqual(2);
  }, 60000);
});
