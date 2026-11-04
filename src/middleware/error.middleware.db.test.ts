import type { Request, Response } from 'express';
import { errorHandlerMiddleware } from './error.middleware';

function run(err: Error): { status: number; body: Record<string, unknown> } {
  let status = 0;
  let body: Record<string, unknown> = {};
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return this;
    },
    getHeader() {
      return undefined;
    },
    setHeader() {
      return this;
    },
  } as unknown as Response;
  errorHandlerMiddleware(
    err,
    { url: '/api/v1/customer/home', method: 'GET', path: '/api/v1/customer/home', headers: {} } as Request,
    res,
    () => undefined,
  );
  return { status, body };
}

describe('errorHandlerMiddleware database failures', () => {
  it('returns 503 for a MongoDB pool checkout timeout', () => {
    const err = new Error('Timed out while checking out a connection from connection pool');
    err.name = 'MongoWaitQueueTimeoutError';
    const result = run(err);
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).toContain('DATABASE_TIMEOUT');
  });

  it('returns 503 when Mongoose has not finished connecting', () => {
    const err = new Error('Operation `users.findOne()` buffering timed out after 10000ms');
    err.name = 'MongooseError';
    const result = run(err);
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).toContain('DATABASE_TIMEOUT');
  });
});
