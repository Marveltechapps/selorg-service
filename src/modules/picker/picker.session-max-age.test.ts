/**
 * PHI-04: picker refresh rejects sessions older than the configured maximum age.
 */
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

const SECRET = 'picker-session-test-secret';
const userId = '507f1f77bcf86cd799439011';
const sid = 'picker-sid-1';

const findById = jest.fn();

jest.mock('./picker.models', () => ({
  PickerUser: { findById: (...args: unknown[]) => findById(...args) },
}));

jest.mock('./picker.auth.service', () => ({
  PICKER_JWT_SECRET: 'picker-session-test-secret',
  PICKER_TOKEN_AUDIENCE: 'picker',
}));

jest.mock('./picker.config', () => ({
  pickerConfig: {
    sessionMaxAgeDays: 30,
  },
}));

import { authenticatePickerForRefresh } from './picker.auth.middleware';

function mockRes() {
  const res: Partial<Response> & { statusCode?: number; body?: unknown } = {};
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res as Response;
  });
  res.json = jest.fn((body: unknown) => {
    res.body = body;
    return res as Response;
  });
  return res as Response & { statusCode?: number; body?: any };
}

describe('PHI-04 picker refresh session maximum age', () => {
  beforeEach(() => {
    findById.mockReset();
    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: userId,
          sessionToken: sid,
          sessionStartedAt: new Date(),
          status: 'ACTIVE',
          deliveryMode: 'standard',
          currentLocationId: null,
          activeShiftId: null,
          isOnline: false,
          workforceRole: 'picker',
        }),
      }),
    });
  });

  it('allows refresh for a valid in-age session', async () => {
    const token = jwt.sign(
      { sub: userId, userId, id: userId, sid, typ: 'picker' },
      SECRET,
      { expiresIn: '7d', audience: 'picker' },
    );
    const req = { headers: { authorization: `Bearer ${token}` } } as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects when sessionStartedAt exceeds max age', async () => {
    const started = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: userId,
          sessionToken: sid,
          sessionStartedAt: started,
          status: 'ACTIVE',
          deliveryMode: 'standard',
          currentLocationId: null,
          activeShiftId: null,
          isOnline: false,
          workforceRole: 'picker',
        }),
      }),
    });
    const token = jwt.sign(
      { sub: userId, userId, id: userId, sid, typ: 'picker' },
      SECRET,
      { expiresIn: '7d', audience: 'picker' },
    );
    const req = { headers: { authorization: `Bearer ${token}` } } as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body?.error?.appCode).toBe('AUTH_SESSION_EXPIRED');
  });

  it('rejects just after the max-age boundary and allows just before', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const token = jwt.sign(
      { sub: userId, userId, id: userId, sid, typ: 'picker' },
      SECRET,
      { expiresIn: '7d', audience: 'picker' },
    );

    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: userId,
          sessionToken: sid,
          sessionStartedAt: new Date(Date.now() - 30 * dayMs + 60_000),
          status: 'ACTIVE',
          deliveryMode: 'standard',
          currentLocationId: null,
          activeShiftId: null,
          isOnline: false,
          workforceRole: 'picker',
        }),
      }),
    });
    const okRes = mockRes();
    const okNext = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${token}` } } as Request,
      okRes,
      okNext,
    );
    expect(okNext).toHaveBeenCalled();

    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: userId,
          sessionToken: sid,
          sessionStartedAt: new Date(Date.now() - 30 * dayMs - 60_000),
          status: 'ACTIVE',
          deliveryMode: 'standard',
          currentLocationId: null,
          activeShiftId: null,
          isOnline: false,
          workforceRole: 'picker',
        }),
      }),
    });
    const badRes = mockRes();
    const badNext = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${token}` } } as Request,
      badRes,
      badNext,
    );
    expect(badNext).not.toHaveBeenCalled();
    expect(JSON.stringify(badRes.body)).toContain('AUTH_SESSION_EXPIRED');
  });

  it('rejects mismatched session id', async () => {
    findById.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: userId,
          sessionToken: 'other',
          sessionStartedAt: new Date(),
          status: 'ACTIVE',
          deliveryMode: 'standard',
          currentLocationId: null,
          activeShiftId: null,
          isOnline: false,
          workforceRole: 'picker',
        }),
      }),
    });
    const token = jwt.sign(
      { sub: userId, userId, id: userId, sid, typ: 'picker' },
      SECRET,
      { expiresIn: '7d', audience: 'picker' },
    );
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${token}` } } as Request,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).toContain('AUTH_SESSION_EXPIRED');
  });
});
