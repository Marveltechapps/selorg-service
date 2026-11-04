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
  const names = (await mongoose.connection.db!.listCollections().toArray()).map((n) => n.name).sort();
  console.log(
    JSON.stringify({
      db: mongoose.connection.name,
      count: names.length,
      idem: names.filter((n) => /idem/i.test(n)),
      sample: names.filter((n) => /customer|order/i.test(n)).slice(0, 40),
    }),
  );
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
