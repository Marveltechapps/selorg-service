/**
 * Manual push notification test.
 * Run: npx ts-node scripts/test-push.ts [userId]
 */
import '../src/config/env';
import mongoose from 'mongoose';
import { sendToTokens } from '../src/services/fcm.service';

const RIDER_USER_ID = process.argv[2] || '6ab2e23926e9522c72a20c21';
const MONGO_URI = process.env.MONGO_URI!;

async function main() {
  console.log('\n📲  Push Notification Test');
  console.log('─'.repeat(50));
  console.log('Rider userId :', RIDER_USER_ID);
  console.log('Firebase Proj:', process.env.FIREBASE_PROJECT_ID || '❌ NOT SET');
  console.log('Firebase Email:', process.env.FIREBASE_CLIENT_EMAIL ? '✅ set' : '❌ NOT SET');
  console.log('Firebase Key :', process.env.FIREBASE_PRIVATE_KEY ? '✅ set' : '❌ NOT SET');
  console.log();

  await mongoose.connect(MONGO_URI);
  console.log('✅ MongoDB connected\n');

  // 1. Check push tokens
  const db = mongoose.connection.db!;
  const tokenDocs = await db
    .collection('picker_push_tokens')
    .find({ pickerId: new mongoose.Types.ObjectId(RIDER_USER_ID) })
    .toArray();

  if (tokenDocs.length === 0) {
    console.log('❌ No push tokens found for this rider.');
    console.log('   The app has not registered an FCM token yet.');
    console.log('   Check: Settings → push enabled, notification permission granted, app rebuilt with google-services.json');

    // Also check if token registered under old field
    const user = await db.collection('pickerusers').findOne({ _id: new mongoose.Types.ObjectId(RIDER_USER_ID) });
    if ((user as any)?.pushToken) {
      console.log('\n   ℹ️  Found legacy pushToken on PickerUser:', String((user as any).pushToken).slice(0, 40) + '…');
      console.log('   Trying to send to that token…\n');
      const sent = await sendToTokens([(user as any).pushToken], {
        title: '📋 Documents Required',
        body: 'Admin has requested additional documents. Tap to upload.',
        data: { type: 'docs_required' },
      });
      console.log(sent > 0 ? '✅ Sent via legacy token!' : '❌ Legacy token also failed.');
    }
    await mongoose.disconnect();
    return;
  }

  console.log(`✅ Found ${tokenDocs.length} push token(s):\n`);
  tokenDocs.forEach((t: any, i: number) => {
    console.log(`  [${i + 1}] platform : ${t.platform || 'unknown'}`);
    console.log(`       token    : ${String(t.token).slice(0, 50)}…`);
    console.log(`       deviceId : ${t.deviceId || 'n/a'}`);
    console.log(`       updated  : ${t.updatedAt || t.createdAt}`);
    console.log();
  });

  // 2. Send test notification
  const tokens = tokenDocs.map((t: any) => t.token).filter(Boolean) as string[];
  console.log(`📤 Sending to ${tokens.length} token(s)…\n`);

  const sent = await sendToTokens(tokens, {
    title: '📋 Documents Required',
    body: 'Admin has requested additional documents. Tap to upload.',
    data: { type: 'docs_required', applicationId: 'test-manual' },
  });

  if (sent > 0) {
    console.log(`✅ SUCCESS — push delivered to ${sent}/${tokens.length} device(s)!`);
    console.log('   The notification should appear on the rider phone now.');
  } else {
    console.log('❌ FAILED — 0 successful sends.');
    console.log('\n   Checklist:');
    console.log('   1. Is google-services.json in android/app/ matching project selorg-15948?');
    console.log('   2. Did you rebuild the app after adding google-services.json?');
    console.log('   3. Is the FCM token still fresh? (uninstall/reinstall app to reset)');
    console.log('   4. Are FIREBASE_* vars in .env correct?');
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
