/**
 * Phase 14 — HHD OTP verify expiry / attempt limits (mocked DB; no SMS).
 * Cases 6–8: incorrect OTP, expired OTP, repeated verification attempts.
 */
import crypto from 'crypto';

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockState: {
  doc: Record<string, unknown> | null;
  findOneAndUpdateResult: Record<string, unknown> | null;
  findOneResult: Record<string, unknown> | null;
} = {
  doc: null,
  findOneAndUpdateResult: null,
  findOneResult: null,
};

jest.mock('./hhd.models', () => ({
  HHDOTP: {
    findOne: jest.fn(() => ({
      sort: () => ({
        select: () => ({
          lean: () => Promise.resolve(mockState.findOneResult),
        }),
        lean: () => Promise.resolve(mockState.findOneResult),
      }),
      lean: () => Promise.resolve(mockState.findOneResult),
    })),
    findOneAndUpdate: jest.fn(() => ({
      lean: () => Promise.resolve(mockState.findOneAndUpdateResult),
    })),
    updateOne: jest.fn(() => Promise.resolve({ acknowledged: true })),
    countDocuments: jest.fn(() => Promise.resolve(0)),
    deleteMany: jest.fn(() => Promise.resolve({ deletedCount: 0 })),
    create: jest.fn(),
    findById: jest.fn(),
  },
}));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase14-otp-security-test-secret';

import { AppError } from '../../utils/AppError';
import { verifyOTP } from './hhd.otp.service';
import { HHDOTP } from './hhd.models';

function hashOtp(otp: string): string {
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET as string)
    .update(`hhd-otp:${otp}`)
    .digest('hex');
}

describe('HHD verifyOTP limits (cases 6–8)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockState.findOneAndUpdateResult = null;
    mockState.findOneResult = null;
  });

  it('6. incorrect OTP returns false and increments attempt', async () => {
    mockState.findOneAndUpdateResult = {
      _id: 'otp1',
      otp: hashOtp('1111'),
      attemptCount: 0,
      isUsed: false,
      expiresAt: new Date(Date.now() + 60_000),
    };
    await expect(verifyOTP('9500000090', '9999')).resolves.toBe(false);
    expect(HHDOTP.findOneAndUpdate).toHaveBeenCalled();
  });

  it('7. expired / missing live OTP returns false', async () => {
    mockState.findOneAndUpdateResult = null;
    mockState.findOneResult = null;
    await expect(verifyOTP('9500000090', '1111')).resolves.toBe(false);
  });

  it('8. repeated attempts lock out at max', async () => {
    mockState.findOneAndUpdateResult = {
      _id: 'otp1',
      otp: hashOtp('1111'),
      attemptCount: 4, // 5th attempt → lock
      isUsed: false,
      expiresAt: new Date(Date.now() + 60_000),
    };
    await expect(verifyOTP('9500000090', '9999')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    } as Partial<AppError>);
    expect(HHDOTP.updateOne).toHaveBeenCalled();
  });

  it('correct OTP marks used (no plaintext OTP in throw/response path)', async () => {
    mockState.findOneAndUpdateResult = {
      _id: 'otp1',
      otp: hashOtp('4321'),
      attemptCount: 0,
      isUsed: false,
      expiresAt: new Date(Date.now() + 60_000),
    };
    await expect(verifyOTP('9500000090', '4321')).resolves.toBe(true);
    expect(HHDOTP.updateOne).toHaveBeenCalledWith(
      { _id: 'otp1', isUsed: false },
      { $set: { isUsed: true } },
    );
  });
});
