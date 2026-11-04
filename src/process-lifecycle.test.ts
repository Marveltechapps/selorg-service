import fs from 'fs';
import os from 'os';
import path from 'path';
import { canAcceptRequests, recordProcessEvent } from './process-lifecycle';

describe('process lifecycle', () => {
  it('refuses to accept requests before the database is connected', () => {
    expect(canAcceptRequests(false)).toBe(false);
    expect(canAcceptRequests(true)).toBe(true);
  });

  it('writes an uncaught exception before the process can exit', () => {
    const file = path.join(os.tmpdir(), `selorg-fatal-${process.pid}.log`);
    try {
      const err = new Error('listener died');
      err.name = 'MongoWaitQueueTimeoutError';
      recordProcessEvent('uncaughtException', err, file);
      const line = JSON.parse(fs.readFileSync(file, 'utf8').trim());
      expect(line.kind).toBe('uncaughtException');
      expect(line.name).toBe('MongoWaitQueueTimeoutError');
      expect(line.message).toBe('listener died');
      expect(line.pid).toBe(process.pid);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('writes a shutdown event', () => {
    const file = path.join(os.tmpdir(), `selorg-shutdown-${process.pid}.log`);
    try {
      recordProcessEvent('shutdown', new Error('SIGTERM'), file);
      const line = JSON.parse(fs.readFileSync(file, 'utf8').trim());
      expect(line.kind).toBe('shutdown');
      expect(line.message).toBe('SIGTERM');
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
