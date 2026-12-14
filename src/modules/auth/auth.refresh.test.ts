/**
 * Customer refresh rotation: a live token is replaced once, a parallel reuse
 * inside the grace window does not wipe the new session, and an expired
 * access JWT cannot mint a refresh token.
 */
process.env.CUSTOMER_JWT_SECRET = process.env.CUSTOMER_JWT_SECRET || 'customer-refresh-test-secret-32chars';
process.env.DISABLE_REDIS = 'true';

import jwt from 'jsonwebtoken';

const findOneAndUpdate = jest.fn();
const findOne = jest.fn();
const create = jest.fn(async () => ({ _id: 'created' }));
const updateMany = jest.fn(async () => ({ acknowledged: true }));
const updateOne = jest.fn(async () => ({ acknowledged: true }));
const findById = jest.fn();

jest.mock('./auth.model', () => ({
  CustomerRefreshToken: {
    findOneAndUpdate: (...args: any[]) => (findOneAndUpdate as (...a: any[]) => unknown)(...args),
    findOne: (...args: any[]) => (findOne as (...a: any[]) => unknown)(...args),
    create: (...args: any[]) => (create as (...a: any[]) => unknown)(...args),
    updateMany: (...args: any[]) => (updateMany as (...a: any[]) => unknown)(...args),
    updateOne: (...args: any[]) => (updateOne as (...a: any[]) => unknown)(...args),
  },
  CustomerUser: {
    findById: (...args: any[]) => (findById as (...a: any[]) => unknown)(...args),
  },
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { bootstrapCustomerRefresh, refreshCustomerSession } from './auth.refresh';

const userId = '507f1f77bcf86cd799439011';

function leanUser() {
  return {
    select: () => ({
      lean: async () => ({
        _id: userId,
        phoneNumber: '9876543210',
        email: null,
        status: 'active',
      }),
    }),
  };
}

describe('customer refresh sessions', () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    findOne.mockReset();
    create.mockClear();
    updateMany.mockClear();
    updateOne.mockClear();
    findById.mockReset();
    findById.mockImplementation(() => leanUser());
  });

  it('rotates a valid refresh token and returns a new pair', async () => {
    findOneAndUpdate.mockResolvedValue({ _id: 'row1', userId });
    const issued = await refreshCustomerSession('old-refresh-token');
    expect(issued.accessToken.split('.')).toHaveLength(3);
    expect(issued.refreshToken).not.toBe('old-refresh-token');
    expect(issued.expiresInSeconds).toBeGreaterThan(0);
    const payload = jwt.decode(issued.accessToken) as { typ?: string; sub?: string };
    expect(payload.typ).toBe('customer');
    expect(payload.sub).toBe(userId);
    expect(create).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('does not revoke the family when the same token is replayed inside the grace window', async () => {
    findOneAndUpdate.mockResolvedValue(null);
    findOne.mockReturnValue({
      select: () => ({
        lean: async () => ({ userId, revokedAt: new Date() }),
      }),
    });
    await expect(refreshCustomerSession('raced-token')).rejects.toMatchObject({
      statusCode: 401,
      code: 'REFRESH_TOKEN_INVALID',
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('revokes every refresh session when a rotated token is reused after the grace window', async () => {
    findOneAndUpdate.mockResolvedValue(null);
    findOne.mockReturnValue({
      select: () => ({
        lean: async () => ({ userId, revokedAt: new Date(Date.now() - 60_000) }),
      }),
    });
    await expect(refreshCustomerSession('stolen-token')).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(updateMany).toHaveBeenCalledWith(
      { userId, revokedAt: null },
      { $set: { revokedAt: expect.any(Date) } },
    );
  });

  it('refuses to mint a refresh token from an expired access JWT', async () => {
    const expired = jwt.sign({ sub: userId, typ: 'customer' }, process.env.CUSTOMER_JWT_SECRET as string, {
      expiresIn: -10,
    });
    await expect(bootstrapCustomerRefresh(expired)).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTH_TOKEN_EXPIRED',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('mints a refresh token for a still-valid access JWT that predates refresh support', async () => {
    const access = jwt.sign({ sub: userId, typ: 'customer' }, process.env.CUSTOMER_JWT_SECRET as string, {
      expiresIn: 60,
    });
    const issued = await bootstrapCustomerRefresh(access);
    expect(issued.refreshToken.length).toBeGreaterThan(20);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
