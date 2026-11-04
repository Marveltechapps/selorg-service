import { classifyCustomerAuthError } from './auth.middleware';

describe('classifyCustomerAuthError', () => {
  it('keeps an expired token as 401', () => {
    const err = new Error('jwt expired');
    err.name = 'TokenExpiredError';
    expect(classifyCustomerAuthError(err)).toMatchObject({ status: 401, appCode: 'AUTH_TOKEN_EXPIRED' });
  });

  it('keeps a malformed token as 401', () => {
    const err = new Error('jwt malformed');
    err.name = 'JsonWebTokenError';
    expect(classifyCustomerAuthError(err)).toMatchObject({ status: 401, appCode: 'AUTH_TOKEN_INVALID' });
  });

  it('returns 503 when the profile lookup times out waiting for a MongoDB connection', () => {
    const err = new Error('Timed out while checking out a connection from connection pool');
    err.name = 'MongoWaitQueueTimeoutError';
    expect(classifyCustomerAuthError(err)).toEqual({
      status: 503,
      message: 'Database is busy. Please retry shortly.',
      appCode: 'DATABASE_TIMEOUT',
    });
  });

  it('returns 503 when MongoDB is disconnected', () => {
    const err = new Error('connection closed');
    err.name = 'MongoNetworkError';
    expect(classifyCustomerAuthError(err).status).toBe(503);
    expect(classifyCustomerAuthError(err).appCode).toBe('DATABASE_UNAVAILABLE');
  });

  it('returns 500 for an unexpected failure', () => {
    expect(classifyCustomerAuthError(new Error('boom'))).toMatchObject({ status: 500, appCode: 'INTERNAL_ERROR' });
  });
});
