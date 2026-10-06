/**
 * Publishes the layouts for the admin dashboard's generic Workspace pages (Inbound ASN, Warehouse
 * Transfers, Transfer Approvals, Warehouse Audit, Store Stock Audit) as `workspace.<moduleId>`
 * platform configs. Without these records those pages show "No data configured for this module yet".
 *
 *   npx ts-node --transpile-only src/scripts/seed-workspace-configs.ts
 *
 * Idempotent — re-running overwrites the same keys with the fixture contents.
 */
import 'dotenv/config';
import { readFileSync } from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { upsertConfig } from '../services/platformConfig.service';

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI / MONGO_URI is not set.');

  const fixture = JSON.parse(
    readFileSync(path.join(__dirname, 'fixtures', 'workspace-configs.json'), 'utf8'),
  ) as Record<string, unknown>;

  await mongoose.connect(uri);
  for (const [moduleId, value] of Object.entries(fixture)) {
    await upsertConfig(
      `workspace.${moduleId}`,
      { value, valueType: 'json', description: `Workspace layout for ${moduleId}` },
      'seed-workspace-configs',
    );
    console.log(`upserted workspace.${moduleId}`);
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
