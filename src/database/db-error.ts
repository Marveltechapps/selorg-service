/**
 * Classifies driver and Mongoose failures that mean the database cannot
 * serve the request. Callers must not report these as authentication errors.
 */

export interface DatabaseServiceError {
  statusCode: 503;
  message: string;
  appCode: 'DATABASE_TIMEOUT' | 'DATABASE_UNAVAILABLE';
}

export function databaseServiceError(err: unknown): DatabaseServiceError | null {
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err || '');

  const timedOut =
    name === 'MongoWaitQueueTimeoutError' ||
    name === 'MongoNetworkTimeoutError' ||
    /timed out while checking out a connection from connection pool/i.test(message) ||
    /buffering timed out/i.test(message) ||
    /server selection timed out/i.test(message);

  if (timedOut) {
    return {
      statusCode: 503,
      message: 'Database is busy. Please retry shortly.',
      appCode: 'DATABASE_TIMEOUT',
    };
  }

  const unavailable =
    name === 'MongoNetworkError' ||
    name === 'MongoServerSelectionError' ||
    name === 'MongoNotConnectedError' ||
    name === 'MongoTopologyClosedError' ||
    name === 'MongoServerClosedError' ||
    /before initial connection is complete/i.test(message) ||
    (name === 'MongooseError' && /cannot call/i.test(message));

  if (unavailable) {
    return {
      statusCode: 503,
      message: 'Database is not available. Please retry shortly.',
      appCode: 'DATABASE_UNAVAILABLE',
    };
  }

  return null;
}
