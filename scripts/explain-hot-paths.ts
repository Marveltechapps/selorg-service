/**
 * Read-only explain of the customer hot paths on the staging database.
 * Prints no connection string. Does not create or drop indexes.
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
if (!uri.includes('selorg_test_02')) {
  throw new Error('refusing: database is not the staging test database');
}

function compact(explain: any) {
  const stats = explain?.executionStats || explain?.stages?.[0]?.executionStats || null;
  const planner = explain?.queryPlanner || explain?.stages?.[0]?.$cursor?.queryPlanner || explain?.queryPlanner;
  const winning = planner?.winningPlan;
  const index =
    winning?.inputStage?.indexName ||
    winning?.inputStage?.inputStage?.indexName ||
    winning?.stage ||
    null;
  return {
    executionTimeMillis: stats?.executionTimeMillis ?? explain?.executionStats?.executionTimeMillis ?? null,
    totalDocsExamined: stats?.totalDocsExamined ?? null,
    totalKeysExamined: stats?.totalKeysExamined ?? null,
    nReturned: stats?.nReturned ?? null,
    stage: winning?.stage || explain?.stages?.map((s: any) => s?.$cursor?.queryPlanner?.winningPlan?.stage || s?.stage).filter(Boolean) || null,
    index,
  };
}

async function main() {
  await mongoose.connect(uri, { maxPoolSize: 5, minPoolSize: 0, serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  if (!db) throw new Error('no db');

  const products = db.collection('customer_products');
  const searchPipeline = [
    {
      $match: {
        isActive: true,
        isSaleable: true,
        classification: 'Style',
        status: { $nin: ['inactive', 'draft'] },
        $text: { $search: 'rice' },
      },
    },
    {
      $facet: {
        data: [
          { $addFields: { score: { $meta: 'textScore' } } },
          { $sort: { score: { $meta: 'textScore' } } },
          { $limit: 10 },
        ],
        meta: [{ $count: 'total' }],
      },
    },
  ];

  const searchExplain = await db.command({
    explain: {
      aggregate: 'customer_products',
      pipeline: searchPipeline,
      cursor: {},
    },
    verbosity: 'executionStats',
  });
  const sample = await products.findOne(
    { isActive: true, isSaleable: true, classification: 'Style' },
    { projection: { _id: 1 } },
  );
  const inventoryExplain = sample
    ? await db.collection('store_inventory').find({ productId: { $in: [sample._id] } }).limit(20).explain('executionStats')
    : null;

  const homeExplain = await db.collection('customer_home_sections').find({ isActive: true }).sort({ order: 1, createdAt: 1 }).explain('executionStats');
  const categoryExplain = await db
    .collection('customer_categories')
    .find({ isActive: true, parentId: { $in: [null] } })
    .sort({ order: 1 })
    .explain('executionStats');
  const bannerExplain = await db.collection('customer_banners').find({ slot: 'hero', isActive: true }).sort({ order: 1 }).explain('executionStats');

  const collections = ['customer_products', 'store_inventory', 'customer_orders', 'customer_home_sections', 'customer_categories', 'customer_banners'];
  const indexes: Record<string, unknown> = {};
  const counts: Record<string, number> = {};
  for (const name of collections) {
    const col = db.collection(name);
    counts[name] = await col.estimatedDocumentCount();
    indexes[name] = await col.indexes();
    try {
      const usage = await col.aggregate([{ $indexStats: {} }]).toArray();
      indexes[`${name}Usage`] = usage.map((row) => ({
        name: row.name,
        ops: row.accesses?.ops ?? null,
        since: row.accesses?.since ?? null,
      }));
    } catch (err) {
      indexes[`${name}Usage`] = { error: (err as Error).message };
    }
  }

  const duplicateOrderNumbers = await db
    .collection('customer_orders')
    .aggregate([
      { $match: { orderNumber: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$orderNumber', n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $count: 'groups' },
    ])
    .toArray();

  let connections: unknown = null;
  try {
    const status = await db.admin().serverStatus();
    connections = status.connections || null;
  } catch (err) {
    connections = { error: (err as Error).message };
  }

  const report = {
    database: mongoose.connection.name,
    counts,
    search: compact(searchExplain),
    inventory: inventoryExplain ? compact(inventoryExplain) : null,
    home: compact(homeExplain),
    categories: compact(categoryExplain),
    banners: compact(bannerExplain),
    duplicateOrderNumberGroups: duplicateOrderNumbers[0]?.groups || 0,
    connections,
    indexes,
  };

  const out = path.resolve(__dirname, '../../load-testing/reports/mongo-explain-before.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`wrote ${out}`);
  console.log(JSON.stringify({
    database: report.database,
    counts,
    search: report.search,
    inventory: report.inventory,
    home: report.home,
    categories: report.categories,
    banners: report.banners,
    duplicateOrderNumberGroups: report.duplicateOrderNumberGroups,
    connections,
  }));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
