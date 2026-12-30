import path from 'node:path';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { repairSodakkuStorefrontCatalog } from '../src/modules/mastersheet/sodakku-catalog-repair';

dotenv.config({ path: path.resolve(__dirname, '../.env.sodakku') });

async function main(): Promise<void> {
  const uri = String(process.env.MONGO_URI || '').trim();
  if (!uri) throw new Error('MONGO_URI is missing');
  if (String(process.env.APP_BRAND || '').trim().toLowerCase() !== 'sodakku') {
    throw new Error('Refusing to repair a non-Sodakku database');
  }
  await mongoose.connect(uri);
  const dbName = mongoose.connection.name;
  if (dbName !== 'sodakku') {
    throw new Error(`Refusing to repair database ${dbName}`);
  }
  const result = await repairSodakkuStorefrontCatalog();
  console.log(JSON.stringify(result));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : 'repair failed');
  try {
    await mongoose.disconnect();
  } catch {
    /* already closed */
  }
  process.exit(1);
});
