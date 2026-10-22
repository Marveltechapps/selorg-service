import mongoose from 'mongoose';

afterAll(async () => {
  await mongoose.disconnect().catch(() => undefined);
  try {
    const { getRedisClient } = await import('./database/redis');
    const client = getRedisClient();
    if (client) client.disconnect();
  } catch {
    // Redis is optional in unit tests.
  }
});
