import assert from 'node:assert/strict';
import test from 'node:test';
import { planExposedCredentialRevocation } from './lib/revocation-plan.mjs';

test('plans clearance of session, refresh, and OTP fields without copying the secret values', () => {
  const session = 'fixture-session-token';
  const refresh = 'fixture-refresh-hash';
  const otp = 'fixture-otp-hash';
  const plan = planExposedCredentialRevocation({
    deleted: {
      picker_users: [{ _id: 'p1', sessionToken: session, locationOtp: '123456', name: 'kept-out' }],
      hhd_refresh_tokens: [{ _id: 'r1', tokenHash: refresh }],
      useremailverifications: [{ _id: 'e1', otpHash: otp }],
      customer_orders: [{ _id: 'o1', orderNumber: 'ORD-1' }],
    },
    modified: {
      picker_users: [{ _id: 'p2', sessionToken: session }],
    },
  });

  assert.deepEqual(plan, [
    { collection: 'picker_users', id: 'p1', unset: ['sessionToken', 'locationOtp'] },
    { collection: 'hhd_refresh_tokens', id: 'r1', unset: ['tokenHash'] },
    { collection: 'useremailverifications', id: 'e1', unset: ['otpHash'] },
    { collection: 'picker_users', id: 'p2', unset: ['sessionToken'] },
  ]);
  const serialized = JSON.stringify(plan);
  assert.equal(serialized.includes(session), false);
  assert.equal(serialized.includes(refresh), false);
  assert.equal(serialized.includes(otp), false);
});
