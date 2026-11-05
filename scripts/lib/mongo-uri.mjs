/**
 * Operational scripts must take the database connection from the environment.
 * There is no default host, user, or password in source.
 */
export function requireMongoUri(env = process.env) {
  const raw = env.MONGODB_URI;
  if (typeof raw !== 'string' || raw.trim() === '') {
    const error = new Error('MONGODB_URI is required. Refusing to connect.');
    error.code = 'MONGODB_URI_MISSING';
    throw error;
  }
  const uri = raw.trim();
  if (!/^mongodb(\+srv)?:\/\//i.test(uri)) {
    const error = new Error('MONGODB_URI must start with mongodb:// or mongodb+srv://. Refusing to connect.');
    error.code = 'MONGODB_URI_INVALID';
    throw error;
  }
  return uri;
}
