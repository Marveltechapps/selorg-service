/**
 * Staging-only: ensure unique (userId, key) on customer_order_idempotency.
 * Dedupes blank collisions first if any exist.
 */
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

function loadEnv(file: string) {
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

async function main() {
  loadEnv(path.resolve(__dirname, '../.env.staging.runtime'));
  if (!String(process.env.MONGO_URI || '').includes('selorg_test_02')) throw new Error('refuse');
  await mongoose.connect(process.env.MONGO_URI!, { maxPoolSize: 5 });
  const col = mongoose.connection.db!.collection('customer_order_idempotency');

  const dups = await col
    .aggregate([
      { $group: { _id: { userId: '$userId', key: '$key' }, n: { $sum: 1 }, ids: { $push: '$_id' } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray();

  let removed = 0;
  for (const group of dups) {
    const ids = (group.ids as mongoose.Types.ObjectId[]).slice(1);
    if (ids.length) {
      const res = await col.deleteMany({ _id: { $in: ids } });
      removed += res.deletedCount || 0;
    }
  }

  await col.createIndex({ userId: 1, key: 1 }, { unique: true, name: 'userId_1_key_1' });
  await col.createIndex({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24, name: 'createdAt_1_ttl' });

  const indexes = await col.indexes();
  const report = {
    database: mongoose.connection.name,
    duplicatesRemoved: removed,
    indexes: indexes.map((i) => ({ name: i.name, key: i.key, unique: !!i.unique })),
  };
  console.log(JSON.stringify(report, null, 2));
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
