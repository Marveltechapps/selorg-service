/**
 * Phase 23 — blocklist check before CustomerUser.findById.
 */
const findById = jest.fn();
const has = jest.fn();

jest.mock('../modules/auth/auth.model', () => ({
  CustomerUser: { findById: (...args: unknown[]) => findById(...args) },
}));

jest.mock('../utils/auth', () => ({
  getCustomerJwtSecret: () => 'phase23-test-secret-at-least-32-chars!!',
  getAdminJwtSecret: () => 'phase23-admin-secret-at-least-32-chars!!!',
  tokenBlocklist: { has: (...args: unknown[]) => has(...args) },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { resolveCustomerFromToken } from './auth.middleware';
import { clearCustomerAuthCache } from './customer-auth-cache';

describe('resolveCustomerFromToken Phase 23 revoke order', () => {
  const sub = new mongoose.Types.ObjectId().toHexString();
  const secret = 'phase23-test-secret-at-least-32-chars!!';

  beforeEach(() => {
    jest.clearAllMocks();
    clearCustomerAuthCache();
  });

  it('returns revoked without loading CustomerUser', async () => {
    has.mockResolvedValue(true);
    const token = jwt.sign({ sub, typ: 'customer' }, secret, { expiresIn: '1h' });
    const result = await resolveCustomerFromToken(token);
    expect(result).toBe('revoked');
    expect(has).toHaveBeenCalledTimes(1);
    expect(findById).not.toHaveBeenCalled();
  });

  it('loads profile without passwordHash when not revoked', async () => {
    has.mockResolvedValue(false);
    const lean = jest.fn().mockResolvedValue({ _id: sub, status: 'active', name: 'T' });
    const select = jest.fn(() => ({ lean }));
    findById.mockReturnValue({ select });
    const token = jwt.sign({ sub, typ: 'customer' }, secret, { expiresIn: '1h' });
    const result = await resolveCustomerFromToken(token);
    expect(result).toMatchObject({ _id: sub });
    expect(select).toHaveBeenCalledWith('-passwordHash');
  });

  it('reuses the cached profile for the next request', async () => {
    has.mockResolvedValue(false);
    const lean = jest.fn().mockResolvedValue({ _id: sub, status: 'active', name: 'T' });
    const select = jest.fn(() => ({ lean }));
    findById.mockReturnValue({ select });
    const token = jwt.sign({ sub, typ: 'customer' }, secret, { expiresIn: '1h' });
    await resolveCustomerFromToken(token);
    await resolveCustomerFromToken(token);
    expect(findById).toHaveBeenCalledTimes(1);
  });
});
