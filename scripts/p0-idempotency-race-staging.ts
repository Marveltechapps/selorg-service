/**
 * Staging-only: concurrent inserts with the same userId+key must yield one document.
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
  const uri = process.env.MONGO_URI || '';
  if (!uri.includes('selorg_test_02')) throw new Error('refusing: not selorg_test_02');
  await mongoose.connect(uri, { maxPoolSize: 10, minPoolSize: 0 });
  if (mongoose.connection.name !== 'selorg_test_02') throw new Error('wrong db');

  const idem = mongoose.connection.db!.collection('customer_order_idempotency');
  const userId = new mongoose.Types.ObjectId();
  const key = `p0-idem-${Date.now()}`;
  await idem.deleteMany({ userId, key });

  const insert = () =>
    idem.insertOne({
      userId,
      key,
      statusCode: 0,
      response: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

  const results = await Promise.allSettled(Array.from({ length: 20 }, () => insert()));
  const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
  const rejected = results.filter((r) => r.status === 'rejected').length;
  const count = await idem.countDocuments({ userId, key });
  await idem.deleteMany({ userId, key });

  const report = {
    database: mongoose.connection.name,
    collection: 'customer_order_idempotency',
    insertAttempts: 20,
    insertOk: fulfilled,
    insertRejected: rejected,
    documentsForKey: count,
    pass: count === 1 && fulfilled === 1,
  };
  const out = path.resolve(__dirname, '../../performance-testing/reports/p0-idempotency-race-staging.json');
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  await mongoose.disconnect();
  process.exit(report.pass ? 0 : 2);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
