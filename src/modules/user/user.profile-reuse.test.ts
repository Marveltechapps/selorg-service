/**
 * Phase 18 — profile GET must reuse auth-preloaded document (no second findById)
 * and must never return credential fields.
 */
jest.mock('./user.repository', () => ({
  findProfileById: jest.fn(),
}));

jest.mock('../../utils/publicUserId', () => ({
  claimPublicId: jest.fn(),
  needsSequentialPublicId: jest.fn(() => false),
}));

jest.mock('../../utils/cache', () => ({
  cacheService: { delPattern: jest.fn() },
}));

jest.mock('../../utils/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../auth/auth.model', () => ({
  CustomerUser: {},
}));

import { findProfileById } from './user.repository';
import { getProfile } from './user.service';

describe('getProfile auth-document reuse', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips repository when preloaded _id matches customerId', async () => {
    const id = '6ae854b0050bffec6dbaed7a';
    const result = await getProfile(id, {
      _id: id,
      name: 'Load Test',
      email: 'x@example.com',
      passwordHash: 'SECRET',
      uniqueId: 'CUS-100',
    });
    expect(findProfileById).not.toHaveBeenCalled();
    expect(result).toMatchObject({ name: 'Load Test', email: 'x@example.com' });
    expect((result as Record<string, unknown>).passwordHash).toBeUndefined();
  });

  it('loads from repository when preload missing or mismatched', async () => {
    const id = '6ae854b0050bffec6dbaed7a';
    (findProfileById as jest.Mock).mockResolvedValue({
      _id: id,
      name: 'From DB',
      email: 'y@example.com',
      uniqueId: 'CUS-101',
    });
    const result = await getProfile(id, { _id: '000000000000000000000000', name: 'Wrong' });
    expect(findProfileById).toHaveBeenCalledWith(id);
    expect(result).toMatchObject({ name: 'From DB' });
  });
});
