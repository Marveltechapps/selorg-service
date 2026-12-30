#!/usr/bin/env node
/**
 * Creates or updates the Sodakku dashboard super-admin in the Sodakku database only.
 *
 *   node scripts/sodakku-seed-admin.mjs
 *
 * Reads credentials from the gitignored .env.sodakku.admin file.
 * Refuses to run against any database that is not the Sodakku sodakku database.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env.sodakku');
const adminFile = path.join(root, '.env.sodakku.admin');

function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1).replace(/^["']|["']$/g, '');
  }
  return out;
}

function mongoTarget(uri) {
  const match = String(uri || '').match(/@([^/?]+)\/([^?]+)/);
  return { host: match?.[1] || '', database: match?.[2] || '' };
}

if (!fs.existsSync(envFile)) {
  console.error('.env.sodakku is missing.');
  process.exit(2);
}

const env = loadEnv(envFile);
if (env.APP_BRAND !== 'sodakku') {
  console.error('Sodakku admin seed requires APP_BRAND=sodakku.');
  process.exit(2);
}
const target = mongoTarget(env.MONGO_URI);
if (target.database !== 'sodakku' || /selorg/i.test(env.MONGO_URI) || /selorg/i.test(target.host)) {
  console.error('Sodakku admin seed refused: MONGO_URI is not the Sodakku sodakku database.');
  process.exit(2);
}

let admin = fs.existsSync(adminFile) ? loadEnv(adminFile) : {};
if (!admin.SODAKKU_ADMIN_EMAIL || !admin.SODAKKU_ADMIN_PASSWORD) {
  admin = {
    SODAKKU_ADMIN_EMAIL: 'admin@sodakku.local',
    SODAKKU_ADMIN_PASSWORD: `Sd@${crypto.randomBytes(9).toString('base64url')}`,
  };
  fs.writeFileSync(
    adminFile,
    `# Gitignored Sodakku dashboard login. Do not commit.\nSODAKKU_ADMIN_EMAIL=${admin.SODAKKU_ADMIN_EMAIL}\nSODAKKU_ADMIN_PASSWORD=${admin.SODAKKU_ADMIN_PASSWORD}\n`,
  );
}

const hashed = await bcrypt.hash(admin.SODAKKU_ADMIN_PASSWORD, 10);
await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
if (mongoose.connection.name !== 'sodakku') {
  await mongoose.disconnect();
  console.error('Sodakku admin seed refused: connected database is not sodakku.');
  process.exit(2);
}

const marker = await mongoose.connection.db.collection('platform_brand_marker').findOne({ _id: 'deployment-brand' });
if (marker && marker.brand && marker.brand !== 'sodakku') {
  await mongoose.disconnect();
  console.error(`Sodakku admin seed refused: database is marked "${marker.brand}".`);
  process.exit(2);
}

const users = mongoose.connection.db.collection('users');
const adminUsers = mongoose.connection.db.collection('adminusers');
await users.updateOne(
  { email: admin.SODAKKU_ADMIN_EMAIL },
  {
    $set: {
      email: admin.SODAKKU_ADMIN_EMAIL,
      password: hashed,
      name: 'Sodakku Admin',
      role: 'super_admin',
      assignedStores: [],
      primaryStoreId: '',
    },
  },
  { upsert: true },
);
await adminUsers.updateOne(
  { email: admin.SODAKKU_ADMIN_EMAIL },
  {
    $set: {
      email: admin.SODAKKU_ADMIN_EMAIL,
      password: hashed,
      name: 'Sodakku Admin',
      role: 'super_admin',
      status: 'active',
      emailVerified: true,
      twoFactorEnabled: false,
      // Demo number for phone OTP login on local Sodakku (see .env.sodakku.example).
      ...(env.ADMIN_OTP_TEST_MOBILE ? { 'metadata.phone': env.ADMIN_OTP_TEST_MOBILE } : {}),
    },
  },
  { upsert: true },
);
await mongoose.disconnect();
console.log(`Sodakku admin ready for ${admin.SODAKKU_ADMIN_EMAIL} in database sodakku.`);
console.log(`Login details are in ${path.basename(adminFile)}.`);
