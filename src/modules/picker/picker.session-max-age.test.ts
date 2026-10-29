/**
 * NEW-04 / PHI-04: picker refresh uses a sliding sessionStartedAt window.
 */
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

const SECRET = 'picker-session-test-secret';
const userId = '507f1f77bcf86cd799439011';
const sid = 'picker-sid-1';

const findById = jest.fn<unknown, unknown[]>();
const updateOne = jest.fn<Promise<{ acknowledged: boolean }>, unknown[]>(async () => ({ acknowledged: true }));

function emptyFindOne() {
  return { select: () => ({ lean: async () => null }) };
}

jest.mock('./picker.models', () => ({
  PickerUser: {
    findById: (...args: unknown[]) => findById(...args),
    updateOne: (...args: unknown[]) => updateOne(...args),
  },
  PickerActionLog: { create: jest.fn(async () => undefined) },
  PickerShiftAssignment: { findOne: jest.fn(() => emptyFindOne()) },
  PickerAttendance: { findOne: jest.fn(() => emptyFindOne()) },
  parseWorkforceRole: (v: unknown) => v,
  pickerDisplayRole: () => 'picker',
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: { findOne: jest.fn(() => ({ lean: async () => null })) },
}));

jest.mock('./picker.auth.service', () => {
  const actual = jest.requireActual('./picker.auth.service') as Record<string, unknown>;
  return {
    ...actual,
    PICKER_JWT_SECRET: 'picker-session-test-secret',
    PICKER_TOKEN_AUDIENCE: 'picker',
  };
});

jest.mock('./picker.config', () => ({
  pickerConfig: {
    sessionMaxAgeDays: 30,
    tokenTtlDays: 7,
  },
  toApiAccountStatus: (status?: string | null) => {
    switch (String(status || '').toUpperCase()) {
      case 'ACTIVE': return 'active';
      case 'INACTIVE': return 'inactive';
      case 'REJECTED': return 'rejected';
      case 'SUSPENDED': return 'suspended';
      default: return 'pending';
    }
  },
}));

jest.mock('../../services/realtime.service', () => ({
  emitOpsUpdate: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { authenticatePickerForRefresh } from './picker.auth.middleware';
import { logout, refreshSession } from './picker.auth.service';

function mockRes() {
  const res: Partial<Response> & { statusCode?: number; body?: any } = {};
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

function tokenFor(sessionId = sid) {
  return jwt.sign(
    { sub: userId, userId, id: userId, sid: sessionId, typ: 'picker' },
    SECRET,
    { expiresIn: '7d', audience: 'picker' },
  );
}

function userDoc(startedAt: Date, sessionToken = sid) {
  return {
    _id: userId,
    sessionToken,
    sessionStartedAt: startedAt,
    status: 'ACTIVE',
    deliveryMode: 'standard',
    currentLocationId: null,
    activeShiftId: null,
    isOnline: false,
    workforceRole: 'picker',
    onlineSince: null,
    save: jest.fn(async function save(this: any) {
      return this;
    }),
  };
}

describe('NEW-04 picker sliding session max age', () => {
  const dayMs = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    findById.mockReset();
    updateOne.mockClear();
  });

  it('allows refresh for a valid in-age session', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => userDoc(new Date()) }),
    });
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor()}` } } as Request,
      res,
      next,
    );
    expect(next).toHaveBeenCalled();
  });

  it('rejects when sessionStartedAt exceeds max age without a refresh', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => userDoc(new Date(Date.now() - 31 * dayMs)) }),
    });
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor()}` } } as Request,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body?.error?.appCode).toBe('AUTH_SESSION_EXPIRED');
  });

  it('sliding window: refresh on day 29 then again on day 58 both succeed', async () => {
    const doc = userDoc(new Date(Date.now() - 29 * dayMs));

    findById.mockImplementation((...args: unknown[]) => {
      if (args.length === 1) return Promise.resolve(doc);
      return {
        select: () => ({
          lean: async () => ({
            ...doc,
            sessionToken: doc.sessionToken,
            sessionStartedAt: doc.sessionStartedAt,
          }),
        }),
      };
    });

    const first = mockRes();
    const firstNext = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor(doc.sessionToken)}` } } as Request,
      first,
      firstNext,
    );
    expect(firstNext).toHaveBeenCalled();

    const refreshed = await refreshSession(userId);
    expect(refreshed.success).toBe(true);
    expect(doc.sessionStartedAt.getTime()).toBeGreaterThan(Date.now() - 5_000);

    doc.sessionStartedAt = new Date(Date.now() - 29 * dayMs);

    const second = mockRes();
    const secondNext = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor(doc.sessionToken)}` } } as Request,
      second,
      secondNext,
    );
    expect(secondNext).toHaveBeenCalled();

    const again = await refreshSession(userId);
    expect(again.success).toBe(true);
  });

  it('allows refresh when sessionStartedAt is 30 days minus 60 seconds ago', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => userDoc(new Date(Date.now() - 30 * dayMs + 60_000)) }),
    });
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor()}` } } as Request,
      res,
      next,
    );
    expect(next).toHaveBeenCalled();
  });
  it('rejects a session not refreshed for more than max age', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => userDoc(new Date(Date.now() - 30 * dayMs - 60_000)) }),
    });
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor()}` } } as Request,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).toContain('AUTH_SESSION_EXPIRED');
  });

  it('rejects mismatched session id', async () => {
    findById.mockReturnValue({
      select: () => ({ lean: async () => userDoc(new Date(), 'other') }),
    });
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await authenticatePickerForRefresh(
      { headers: { authorization: `Bearer ${tokenFor()}` } } as Request,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).toContain('AUTH_SESSION_EXPIRED');
  });

  it('logout clears sessionToken and sessionStartedAt', async () => {
    await logout(userId);
    expect(updateOne).toHaveBeenCalled();
    const set = (updateOne.mock.calls[0]?.[1] as { $set?: Record<string, unknown> })?.$set;
    expect(set?.sessionToken).toBeNull();
    expect(set?.sessionStartedAt).toBeNull();
  });
});