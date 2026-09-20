/**
 * Seed staging racks for all dark stores.
 * Idempotent — skips any rackIdentifier that already exists for that store.
 * Usage: node scripts/seed-staging-racks.mjs
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error('MONGO_URI not set in .env');

function generateRackId() {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).substring(2, 5).toUpperCase();
  return `SR-${ts}-${rand}`;
}

function generateBarcode(storeCode, identifier) {
  return `RACK-${storeCode.toUpperCase()}-${identifier.toUpperCase()}`;
}

// ─── Rack definitions per store ───────────────────────────────────────────────

const RACK_TEMPLATES = [
  // Zone A — main dispatch zone
  { rackIdentifier: 'A1', name: 'Zone A – Rack 1', zone: 'Zone A', bagSlots: 10 },
  { rackIdentifier: 'A2', name: 'Zone A – Rack 2', zone: 'Zone A', bagSlots: 10 },
  { rackIdentifier: 'A3', name: 'Zone A – Rack 3', zone: 'Zone A', bagSlots: 8  },
  // Zone B — express orders
  { rackIdentifier: 'B1', name: 'Zone B – Rack 1', zone: 'Zone B', bagSlots: 10 },
  { rackIdentifier: 'B2', name: 'Zone B – Rack 2', zone: 'Zone B', bagSlots: 10 },
  // Zone C — bulk / large orders
  { rackIdentifier: 'C1', name: 'Zone C – Rack 1', zone: 'Zone C', bagSlots: 6  },
  { rackIdentifier: 'C2', name: 'Zone C – Rack 2', zone: 'Zone C', bagSlots: 6  },
  // Zone D — cold/perishable
  { rackIdentifier: 'D1', name: 'Zone D – Cold Rack 1', zone: 'Zone D', bagSlots: 8 },
];

async function seed() {
  await mongoose.connect(MONGO_URI);
  console.log('Connected to MongoDB\n');

  const stores = await mongoose.connection
    .collection('dark_stores')
    .find({}, { projection: { _id: 1, name: 1, code: 1 } })
    .toArray();

  console.log(`Found ${stores.length} dark store(s):\n`);
  stores.forEach((s) => console.log(`  • ${s.name} (${s.code}) — ${s._id}`));
  console.log();

  const col = mongoose.connection.collection('staging_racks');
  let created = 0;
  let skipped = 0;

  for (const store of stores) {
    const storeId = store._id;
    const storeName = store.name.trim();
    const storeCode = store.code.trim();

    for (const tpl of RACK_TEMPLATES) {
      const identifier = tpl.rackIdentifier.toUpperCase();

      const exists = await col.findOne({
        rackIdentifier: identifier,
        darkStoreId: storeId,
      });

      if (exists) {
        console.log(`  SKIP  ${storeCode} / ${identifier} — already exists`);
        skipped++;
        continue;
      }

      const doc = {
        rackId: generateRackId(),
        name: tpl.name,
        rackIdentifier: identifier,
        darkStoreId: storeId,
        darkStoreName: storeName,
        darkStoreCode: storeCode,
        zone: tpl.zone,
        bagSlots: tpl.bagSlots,
        status: 'active',
        barcode: generateBarcode(storeCode, identifier),
        labelPrinted: false,
        occupiedSlots: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await col.insertOne(doc);
      console.log(`  CREATE ${storeCode} / ${identifier}  barcode: ${doc.barcode}  slots: ${tpl.bagSlots}`);
      created++;
    }
    console.log();
  }

  const total = await col.countDocuments();
  console.log(`\nDone. Created: ${created}  Skipped: ${skipped}  Total racks in DB: ${total}`);
  await mongoose.disconnect();
}

seed().catch((err) => { console.error(err); process.exit(1); });
