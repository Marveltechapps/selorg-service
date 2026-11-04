import { databaseServiceError } from './db-error';

describe('databaseServiceError', () => {
  it('maps a pool checkout timeout to 503', () => {
    const err = new Error('Timed out while checking out a connection from connection pool');
    err.name = 'MongoWaitQueueTimeoutError';
    expect(databaseServiceError(err)).toEqual({
      statusCode: 503,
      message: 'Database is busy. Please retry shortly.',
      appCode: 'DATABASE_TIMEOUT',
    });
  });

  it('maps a disconnected driver to 503 unavailable', () => {
    const err = new Error('topology was destroyed');
    err.name = 'MongoNotConnectedError';
    expect(databaseServiceError(err)?.appCode).toBe('DATABASE_UNAVAILABLE');
  });

  it('does not treat an invalid token as a database failure', () => {
    const err = new Error('jwt malformed');
    err.name = 'JsonWebTokenError';
    expect(databaseServiceError(err)).toBeNull();
  });
});
