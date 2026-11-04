/**
 * Staging-only: prove conditional reserve cannot oversell the last unit.
 * Creates a temporary store_inventory row on selorg_test_02, races parallel
 * findOneAndUpdate calls matching production $expr, then deletes the row.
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

loadEnv(path.resolve(__dirname, '../.env.staging.runtime'));
const uri = process.env.MONGO_URI || '';
if (!uri.includes('selorg_test_02')) throw new Error('refusing: not selorg_test_02');

function docFromFindOneAndUpdate(result: unknown): Record<string, unknown> | null {
  if (result == null) return null;
  if (typeof result === 'object' && result !== null && 'value' in result) {
    const value = (result as { value?: unknown }).value;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  }
  if (typeof result === 'object' && result !== null && '_id' in result) {
    return result as Record<string, unknown>;
  }
  return null;
}

async function reserveOnce(
  col: mongoose.mongo.Collection,
  storeId: mongoose.Types.ObjectId,
  productId: mongoose.Types.ObjectId,
  qty: number,
) {
  const updated = await col.findOneAndUpdate(
    {
      productId,
      storeId,
      isAvailable: { $ne: false },
      $expr: {
        $gte: [{ $subtract: [{ $ifNull: ['$quantity', 0] }, { $ifNull: ['$reservedQty', 0] }] }, qty],
      },
    },
    { $inc: { reservedQty: qty } },
    { returnDocument: 'after' },
  );
  return docFromFindOneAndUpdate(updated) != null;
}

async function main() {
  await mongoose.connect(uri, { maxPoolSize: 20, minPoolSize: 0 });
  if (mongoose.connection.name !== 'selorg_test_02') throw new Error('wrong db');
  const col = mongoose.connection.db!.collection('store_inventory');

  const storeId = new mongoose.Types.ObjectId();
  const productId = new mongoose.Types.ObjectId();
  const marker = `p0-race-${Date.now()}`;
  await col.insertOne({
    storeId,
    productId,
    quantity: 1,
    reservedQty: 0,
    isAvailable: true,
    lowStockThreshold: 0,
    _p0RaceMarker: marker,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const runners = 40;
  const results = await Promise.all(
    Array.from({ length: runners }, () => reserveOnce(col, storeId, productId, 1)),
  );
  const wins = results.filter(Boolean).length;
  const row = await col.findOne({ storeId, productId });
  await col.deleteOne({ storeId, productId, _p0RaceMarker: marker });

  const report = {
    database: mongoose.connection.name,
    parallelAttempts: runners,
    successfulReserves: wins,
    finalReservedQty: row?.reservedQty ?? null,
    finalQuantity: row?.quantity ?? null,
    pass: wins === 1 && Number(row?.reservedQty) === 1,
  };
  const out = path.resolve(__dirname, '../../performance-testing/reports/p0-inventory-race-staging.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  await mongoose.disconnect();
  process.exit(report.pass ? 0 : 2);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
