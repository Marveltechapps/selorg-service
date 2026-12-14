/**
 * One-shot probe against the configured Mongo database.
 * Creates a throwaway customer, rotates a refresh token, then deletes both.
 * Prints no tokens and no connection string.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { CustomerRefreshToken, CustomerUser } from '../src/modules/auth/auth.model';
import {
  issueCustomerSession,
  refreshCustomerSession,
  revokeCustomerRefreshToken,
} from '../src/modules/auth/auth.refresh';

function codeOf(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) return String((err as { code?: string }).code);
  return '';
}

async function main(): Promise<void> {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('NO_URI');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  const phone = `+9198${String(Date.now()).slice(-8)}`;
  const user = await CustomerUser.create({
    phoneNumber: phone,
    phoneVerified: true,
    status: 'active',
    name: 'refresh-probe',
  });
  try {
    const first = await issueCustomerSession(user);
    if (!first.accessToken || !first.refreshToken) throw new Error('issue failed');
    const second = await refreshCustomerSession(first.refreshToken);
    if (!second.accessToken || second.refreshToken === first.refreshToken) {
      throw new Error('rotation did not replace the refresh token');
    }
    let replayRejected = false;
    try {
      await refreshCustomerSession(first.refreshToken);
    } catch (err) {
      replayRejected = codeOf(err) === 'REFRESH_TOKEN_INVALID';
    }
    if (!replayRejected) throw new Error('replayed refresh token was accepted');
    const third = await refreshCustomerSession(second.refreshToken);
    if (!third.accessToken) throw new Error('the rotated token could not refresh again');
    await revokeCustomerRefreshToken(third.refreshToken);
    let revoked = false;
    try {
      await refreshCustomerSession(third.refreshToken);
    } catch (err) {
      revoked = codeOf(err) === 'REFRESH_TOKEN_INVALID';
    }
    if (!revoked) throw new Error('revoked refresh token was accepted');
    console.log('LIVE_REFRESH_OK');
  } finally {
    await CustomerRefreshToken.deleteMany({ userId: user._id });
    await CustomerUser.deleteOne({ _id: user._id });
    await mongoose.disconnect();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.log('LIVE_REFRESH_FAIL', codeOf(err) || (err as { name?: string })?.name, message.slice(0, 200));
  process.exit(1);
});
