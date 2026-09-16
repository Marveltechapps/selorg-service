require('dotenv').config();
const mongoose = require('mongoose');

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const col = mongoose.connection.collection('customer_orders');
  const id = new mongoose.Types.ObjectId('6aa15300704e9e1e942c31be');
  const before = await col.findOne(
    { _id: id },
    { projection: { deliveryAddress: 1, distanceKm: 1, etaMinutes: 1, riderPayout: 1 } },
  );
  console.log('BEFORE', JSON.stringify(before, null, 2));
  const r = await col.updateOne(
    { _id: id },
    { $unset: { distanceKm: '', etaMinutes: '' }, $set: { riderPayout: 25 } },
  );
  const after = await col.findOne(
    { _id: id },
    { projection: { deliveryAddress: 1, distanceKm: 1, etaMinutes: 1, riderPayout: 1 } },
  );
  console.log('UPDATED', r.modifiedCount);
  console.log('AFTER', JSON.stringify(after, null, 2));
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
