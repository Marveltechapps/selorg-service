import { AppError } from '../../utils/AppError';
import {
  assertOtpSendAllowed,
  recordFailedOtpSession,
} from './otp-rate-limit';

const nonce = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

function phone(prefix: string, n: number): string {
  return `${prefix}-${nonce}-${n}`;
}

describe('workforce OTP limits', () => {
  it('keeps a hub full of riders off the customer network cap', async () => {
    const ip = `10.8.0.${Date.now() % 200}`;
    for (let n = 0; n < 10; n += 1) {
      await assertOtpSendAllowed(phone('cust', n), ip);
    }
    await expect(assertOtpSendAllowed(phone('cust', 10), ip)).rejects.toBeInstanceOf(AppError);

    for (let n = 0; n < 11; n += 1) {
      await assertOtpSendAllowed(phone('rider', n), ip, 'workforce');
    }
  });

  it('locks the rider who mistyped, and leaves the rest of the hub able to sign in', async () => {
    const ip = `10.9.0.${Date.now() % 200}`;
    const blocked = 'rider-blocked';
    for (let n = 0; n < 5; n += 1) {
      await recordFailedOtpSession(blocked, ip, 'workforce');
    }
    await expect(assertOtpSendAllowed(blocked, ip, 'workforce')).rejects.toMatchObject({
      statusCode: 429,
      code: 'OTP_TARGET_LOCKED',
    });
    await expect(assertOtpSendAllowed('rider-next', ip, 'workforce')).resolves.toBeUndefined();
  });
});
