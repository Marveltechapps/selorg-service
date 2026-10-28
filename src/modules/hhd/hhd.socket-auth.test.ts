/**
 * PHI-02: HSD socket auth rejects refresh tokens and revoked sessions.
 */
import jwt from 'jsonwebtoken';

const SECRET = 'test-hsd-socket-secret';
const userId = '507f1f77bcf86cd799439011';
const sid = 'session-abc';

const findById = jest.fn();

jest.mock('./hhd.models', () => ({
  HHDUser: {
    findById: (...args: unknown[]) => findById(...args),
  },
}));

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    connection: { readyState: 1 },
  };
});

import { verifyHhdAccessToken } from './hhd.socket-auth';

describe('PHI-02 HSD socket access-token verification', () => {
  beforeEach(() => {
    findById.mockReset();
    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({ isActive: true, sessionToken: sid }),
      }),
    });
  });

  it('accepts a valid HSD access token', async () => {
    const token = jwt.sign({ id: userId, sid, typ: 'hhd', role: 'picker' }, SECRET, { expiresIn: '1h' });
    const claims = await verifyHhdAccessToken(token, SECRET);
    expect(claims.id).toBe(userId);
    expect(claims.sid).toBe(sid);
  });

  it('rejects a refresh token even when signed with the same secret', async () => {
    const token = jwt.sign({ id: userId, sid, typ: 'hhd_refresh', role: 'picker' }, SECRET, { expiresIn: '30d' });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });

  it('rejects wrong token type', async () => {
    const token = jwt.sign({ id: userId, sid, typ: 'picker' }, SECRET, { expiresIn: '1h' });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });

  it('rejects expired tokens', async () => {
    const token = jwt.sign({ id: userId, sid, typ: 'hhd' }, SECRET, { expiresIn: -10 });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });

  it('rejects invalid signature', async () => {
    const token = jwt.sign({ id: userId, sid, typ: 'hhd' }, 'other-secret', { expiresIn: '1h' });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });

  it('rejects inactive users', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => ({ isActive: false, sessionToken: sid }) }),
    });
    const token = jwt.sign({ id: userId, sid, typ: 'hhd' }, SECRET, { expiresIn: '1h' });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });

  it('rejects mismatched or revoked session', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => ({ isActive: true, sessionToken: 'other-sid' }) }),
    });
    const token = jwt.sign({ id: userId, sid, typ: 'hhd' }, SECRET, { expiresIn: '1h' });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });

  it('rejects logged-out users (null sessionToken)', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => ({ isActive: true, sessionToken: null }) }),
    });
    const token = jwt.sign({ id: userId, sid, typ: 'hhd' }, SECRET, { expiresIn: '1h' });
    await expect(verifyHhdAccessToken(token, SECRET)).rejects.toThrow('AUTH_REQUIRED');
  });
});
