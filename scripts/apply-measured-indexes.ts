/**
 * Staging-only index alignment measured by explain-hot-paths.
 * Replaces the legacy product text index with the schema index, and makes
 * orderNumber unique when no blank or duplicate values exist.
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
if (!uri.includes('selorg_test_02')) throw new Error('refusing: database is not the staging test database');

const LEGACY_TEXT = 'name_text_description.about_text_description.nutrition_text_tag_text';

async function timeSearch(db: mongoose.mongo.Db): Promise<number> {
  const started = Date.now();
  await db.collection('customer_products').aggregate([
    {
      $match: {
        isActive: true,
        isSaleable: true,
        classification: 'Style',
        status: { $nin: ['inactive', 'draft'] },
        $text: { $search: 'rice' },
      },
    },
    { $limit: 10 },
  ]).toArray();
  return Date.now() - started;
}

async function main() {
  await mongoose.connect(uri, { maxPoolSize: 5, minPoolSize: 0, serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.name !== 'selorg_test_02') throw new Error('refusing connected database');

  const before = [];
  for (let i = 0; i < 5; i += 1) before.push(await timeSearch(db));

  const products = db.collection('customer_products');
  const names = (await products.indexes()).map((idx) => idx.name);
  if (names.includes(LEGACY_TEXT)) {
    await products.dropIndex(LEGACY_TEXT);
  }
  if (!names.includes('product_text_search') || names.includes(LEGACY_TEXT)) {
    await products.createIndex(
      {
        name: 'text',
        searchKeywords: 'text',
        brand: 'text',
        sku: 'text',
        'description.about': 'text',
        'description.nutrition': 'text',
        'description.healthBenefits': 'text',
        tag: 'text',
      },
      {
        name: 'product_text_search',
        weights: {
          name: 10,
          searchKeywords: 8,
          brand: 6,
          sku: 5,
          tag: 5,
          'description.about': 2,
          'description.nutrition': 1,
          'description.healthBenefits': 1,
        },
      },
    );
  }

  const orders = db.collection('customer_orders');
  const blank = await orders.countDocuments({
    $or: [{ orderNumber: null }, { orderNumber: '' }, { orderNumber: { $exists: false } }],
  });
  const dupGroups = await orders.aggregate([
    { $match: { orderNumber: { $type: 'string', $gt: '' } } },
    { $group: { _id: '$orderNumber', n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $count: 'groups' },
  ]).toArray();
  let orderIndex = 'skipped';
  if (blank === 0 && (dupGroups[0]?.groups || 0) === 0) {
    const existing = await orders.indexes();
    const current = existing.find((idx) => idx.name === 'orderNumber_1');
    if (!current?.unique) {
      if (current) await orders.dropIndex('orderNumber_1');
      await orders.createIndex({ orderNumber: 1 }, { unique: true, name: 'orderNumber_1' });
      orderIndex = 'unique';
    } else {
      orderIndex = 'already-unique';
    }
  } else {
    orderIndex = `blocked blank=${blank} dupGroups=${dupGroups[0]?.groups || 0}`;
  }

  const after = [];
  for (let i = 0; i < 5; i += 1) after.push(await timeSearch(db));
  const textName = (await products.indexes()).find((idx) => idx.name === 'product_text_search')?.name || 'missing';

  console.log(JSON.stringify({ beforeMs: before, afterMs: after, orderIndex, textName, database: mongoose.connection.name }));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
