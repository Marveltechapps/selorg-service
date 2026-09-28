import '../src/config/env';
import mongoose from 'mongoose';

const PickerUser = mongoose.models.PickerUser ||
  mongoose.model('PickerUser', new mongoose.Schema({}, { strict: false, collection: 'pickerusers' }));

async function main() {
  await mongoose.connect(process.env.MONGO_URI!);
  const riders = await PickerUser.find({})
    .select('_id name status isOnline currentLocationId homeStoreId workforceRole')
    .lean() as any[];
  console.log('\nAll PickerUsers:');
  riders.forEach((r: any) => {
    console.log(`  _id=${r._id}  name=${r.name || '—'}  status=${r.status}  isOnline=${r.isOnline}  role=${r.workforceRole || '—'}  hub=${r.currentLocationId || '—'}  store=${r.homeStoreId || '—'}`);
  });
  await mongoose.disconnect();
}
main();
