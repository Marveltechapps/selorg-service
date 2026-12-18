import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();
await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
console.log('db', db.databaseName);

const cols = (await db.listCollections().toArray()).map((c) => c.name).sort();
const needle = /1792240677637|hero-android|7a5732ce|1792235425707/i;

for (const name of cols) {
  try {
    const hits = await db
      .collection(name)
      .find({
        $or: [
          { imageUrl: needle },
          { videoUrl: needle },
          { bannerImageUrl: needle },
          { thumbnailUrl: needle },
          { heroVideoUrl: needle },
        ],
      })
      .limit(5)
      .toArray();
    if (hits.length) {
      console.log('HIT in', name, hits.length);
      const b = hits[0];
      console.log(
        JSON.stringify(
          {
            _id: b._id,
            title: b.title,
            slot: b.slot,
            imageUrl: b.imageUrl,
            videoUrl: b.videoUrl,
            thumbnailUrl: b.thumbnailUrl,
          },
          null,
          2,
        ),
      );
    }
  } catch {
    /* skip */
  }
}

const bannerCount = await db.collection('banners').countDocuments();
const sample = await db
  .collection('banners')
  .find({ $or: [{ slot: 'hero' }, { title: /mp4/i }] })
  .project({ title: 1, imageUrl: 1, videoUrl: 1, thumbnailUrl: 1, slot: 1, isActive: 1, bannerType: 1 })
  .limit(20)
  .toArray();
console.log('bannerCount', bannerCount);
console.log('hero-ish', JSON.stringify(sample, null, 2));

// homeconfigs / pages
for (const name of ['homeconfigs', 'homeconfigs', 'homesections', 'pages', 'cmspages', 'mastersheets']) {
  if (!cols.includes(name)) continue;
  const docs = await db.collection(name).find({}).limit(3).toArray();
  const blob = JSON.stringify(docs);
  if (needle.test(blob)) console.log('string hit in collection', name);
}

await mongoose.disconnect();
