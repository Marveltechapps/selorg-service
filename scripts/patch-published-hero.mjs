import dotenv from 'dotenv';
import mongoose from 'mongoose';
import fs from 'fs';

dotenv.config();
const urls = JSON.parse(fs.readFileSync(`${process.env.TEMP}/hero_upload_result.json`, 'utf8'));
const needle = /1792240677637-7a5732ce|hero-android-faststart/i;

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
const cols = (await db.listCollections().toArray()).map((c) => c.name);

function patchObj(obj, path = '') {
  let changed = 0;
  if (!obj || typeof obj !== 'object') return 0;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) changed += patchObj(obj[i], `${path}[${i}]`);
    return changed;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && needle.test(v)) {
      if (/poster|thumb|thumbnail/i.test(k) || k === 'thumbnailUrl') {
        obj[k] = urls.posterUrl;
      } else if (/image|video|banner/i.test(k)) {
        obj[k] = urls.videoUrl;
      } else {
        obj[k] = urls.videoUrl;
      }
      changed += 1;
      console.log('patched', path + '.' + k);
    } else if (v && typeof v === 'object') {
      changed += patchObj(v, path ? `${path}.${k}` : k);
    }
  }
  return changed;
}

for (const name of cols) {
  if (!/publish|home|snapshot|version|page/i.test(name)) continue;
  const docs = await db.collection(name).find({}).limit(50).toArray();
  for (const doc of docs) {
    const blob = JSON.stringify(doc);
    if (!needle.test(blob)) continue;
    console.log('found in', name, String(doc._id), 'keys', Object.keys(doc).slice(0, 12).join(','));
    const clone = JSON.parse(blob);
    const n = patchObj(clone);
    if (n > 0) {
      await db.collection(name).replaceOne({ _id: doc._id }, clone);
      console.log('replaced', name, String(doc._id), 'fields', n);
    }
  }
}

// Also ensure customer_banners stays on new urls
await db.collection('customer_banners').updateMany(
  {
    $or: [
      { imageUrl: { $regex: '1792240677637-7a5732ce' } },
      { imageUrl: urls.videoUrl },
      { videoUrl: { $regex: '1792240677637|hero-android' } },
    ],
  },
  {
    $set: {
      imageUrl: urls.videoUrl,
      bannerImageUrl: urls.videoUrl,
      videoUrl: urls.videoUrl,
      thumbnailUrl: urls.posterUrl,
    },
  },
);

await mongoose.disconnect();
console.log('done');
