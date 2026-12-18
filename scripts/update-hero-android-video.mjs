import fs from 'fs';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

const urls = JSON.parse(fs.readFileSync(`${process.env.TEMP}/hero_upload_result.json`, 'utf8'));
const oldNeedle = '1792240677637-7a5732ce';

await mongoose.connect(process.env.MONGO_URI);
const col = mongoose.connection.db.collection('customer_banners');
const match = {
  $or: [
    { imageUrl: { $regex: oldNeedle } },
    { bannerImageUrl: { $regex: oldNeedle } },
    { videoUrl: { $regex: oldNeedle } },
    { thumbnailUrl: { $regex: oldNeedle } },
  ],
};

const before = await col
  .find(match)
  .project({ title: 1, imageUrl: 1, videoUrl: 1, thumbnailUrl: 1, slot: 1 })
  .toArray();
console.log('matched', before.length);
for (const b of before) console.log(String(b._id), b.title, b.slot);

const result = await col.updateMany(match, {
  $set: {
    imageUrl: urls.videoUrl,
    bannerImageUrl: urls.videoUrl,
    videoUrl: urls.videoUrl,
    thumbnailUrl: urls.posterUrl,
  },
});
console.log('modified', result.modifiedCount);

const after = await col
  .find({ _id: before[0]?._id })
  .project({ imageUrl: 1, thumbnailUrl: 1, videoUrl: 1, bannerImageUrl: 1 })
  .toArray();
console.log(JSON.stringify(after, null, 2));

await mongoose.disconnect();
