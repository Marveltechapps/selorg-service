/**
 * RID-02: suspend / reactivate must emit exactly one rider:status_update to the
 * correct rider room after a successful DB update — never on failed updates.
 */
import type { Request, Response, NextFunction } from 'express';

const emit = jest.fn();
const to = jest.fn(() => ({ emit }));
const getIO = jest.fn(() => ({ to }));

const findOneAndUpdate = jest.fn();
const exists = jest.fn();
const findOne = jest.fn();
const actionLogCreate = jest.fn(async () => ({}));
const bulkExists = jest.fn(async () => false);
const orderExists = jest.fn(async () => false);

jest.mock('../../services/realtime.service', () => ({ getIO: () => getIO() }));
jest.mock('../../services/fcm.service', () => ({ sendToTokens: jest.fn(async () => undefined) }));
jest.mock('../../services/audit.service', () => ({ recordAuditLog: jest.fn(async () => undefined) }));
jest.mock('./admin-audit', () => ({
  auditAdminAction: jest.fn(async () => undefined),
  diffFields: jest.fn(),
}));
jest.mock('./staff-scope', () => ({
  assertDarkStoreAccess: jest.fn(async () => undefined),
  darkStoreStaffFilter: jest.fn(() => null),
}));
jest.mock('./rider-master-data.controller', () => ({
  updateRiderStatus: jest.fn(async (_req: Request, res: Response) => {
    res.status(200).json({ success: true, via: 'application' });
  }),
}));

jest.mock('../picker/picker.models', () => ({
  PickerUser: {
    exists,
    findOne,
    findOneAndUpdate,
    findById: jest.fn(),
  },
  PickerActionLog: { create: actionLogCreate },
  PickerDocument: {},
  PickerNotification: { create: jest.fn(async () => ({})) },
  PickerAttendance: {},
  PickerWallet: {},
  PickerTransaction: {},
  PickerWithdrawalRequest: {},
  PickerBankAccount: {},
  PickerWorkLocation: {},
  PickerIssue: {},
  PickerShiftAssignment: {},
  deriveDeliveryMode: jest.fn(),
}));

jest.mock('../picker/picker.rider.models', () => ({
  PickerOnboardingApplication: {},
  PickerLocationPing: {},
  PickerCashLedger: {},
  PickerBulkBatch: { exists: bulkExists },
  PickerPodPhoto: {},
  PickerKitAcknowledgement: {},
  PickerPushToken: { find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })) },
}));

jest.mock('../orders/order.model', () => ({
  Order: { exists: orderExists },
}));
jest.mock('../support/support-ticket.model', () => ({ SupportTicket: {} }));
jest.mock('../picker/picker.cash.service', () => ({ getCashInHand: jest.fn() }));
jest.mock('../picker/picker.format', () => ({ hubDateKey: jest.fn() }));
jest.mock('../../utils/publicUserId', () => ({ ensurePublicIds: jest.fn((x) => x) }));

import { updateRiderAccountStatus } from './rider-detail.controller';
import { notifyWorker } from './worker-approval.service';

const RIDER_A = '507f1f77bcf86cd799439011';
const RIDER_B = '507f1f77bcf86cd799439022';

function riderDoc(status: string, extras: Record<string, unknown> = {}) {
  return {
    _id: RIDER_A,
    currentLocationId: 'hub-a',
    status,
    activeOrderId: null,
    isOnline: false,
    ...extras,
  };
}

function findOneLean(value: unknown) {
  return {
    select: () => ({ lean: async () => value }),
    lean: async () => value,
  };
}

function mockRes() {
  const res = {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

function req(id: string, status: 'ACTIVE' | 'SUSPENDED', note?: string): Request {
  return {
    params: { id },
    body: { status, note: note ?? (status === 'SUSPENDED' ? 'Policy breach review' : undefined) },
    user: { userId: 'admin-1', email: 'admin@selorg.test' },
    ip: '127.0.0.1',
    headers: { 'user-agent': 'jest' },
    get: (name: string) => (name.toLowerCase() === 'user-agent' ? 'jest' : undefined),
  } as unknown as Request;
}

describe('RID-02 rider status socket events', () => {
  beforeEach(() => {
    emit.mockClear();
    to.mockClear();
    getIO.mockClear();
    exists.mockReset();
    findOne.mockReset();
    findOneAndUpdate.mockReset();
    actionLogCreate.mockClear();
    bulkExists.mockResolvedValue(false);
    orderExists.mockResolvedValue(false);
    exists.mockResolvedValue(true);
  });

  it('notifyWorker emits rider:{type} only to rider:{id}', () => {
    notifyWorker(RIDER_A, {
      type: 'status_update',
      title: 'Account suspended',
      body: 'Suspended',
      data: { status: 'suspended' },
    });
    expect(to).toHaveBeenCalledWith(`rider:${RIDER_A}`);
    expect(to).not.toHaveBeenCalledWith(`rider:${RIDER_B}`);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe('rider:status_update');
    expect(emit.mock.calls[0][1]).toMatchObject({ status: 'suspended', title: 'Account suspended' });
  });

  it('notifyWorker is a no-op when userId is missing (no misleading emit)', () => {
    notifyWorker(null, { type: 'status_update', title: 'x', body: 'y' });
    notifyWorker(undefined, { type: 'status_update', title: 'x', body: 'y' });
    expect(emit).not.toHaveBeenCalled();
  });

  it('successful suspend emits one status_update to that rider', async () => {
    findOne.mockReturnValue(findOneLean(riderDoc('ACTIVE', { isOnline: true })));
    findOneAndUpdate.mockReturnValue({
      lean: async () => ({ _id: RIDER_A, status: 'SUSPENDED', rejectedReason: 'Policy breach review' }),
    });

    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await updateRiderAccountStatus(req(RIDER_A, 'SUSPENDED'), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(to).toHaveBeenCalledWith(`rider:${RIDER_A}`);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe('rider:status_update');
    expect(emit.mock.calls[0][1]).toMatchObject({ status: 'suspended' });
  });

  it('failed status update (conflict) does not emit', async () => {
    findOne.mockReturnValue(findOneLean(riderDoc('ACTIVE')));
    findOneAndUpdate.mockReturnValue({ lean: async () => null });

    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await updateRiderAccountStatus(req(RIDER_A, 'SUSPENDED'), res, next);

    expect(next).toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('successful reactivate emits status_update with active', async () => {
    findOne.mockReturnValue(findOneLean(riderDoc('SUSPENDED')));
    findOneAndUpdate.mockReturnValue({
      lean: async () => ({ _id: RIDER_A, status: 'ACTIVE', rejectedReason: null }),
    });

    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await updateRiderAccountStatus(req(RIDER_A, 'ACTIVE'), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][1]).toMatchObject({ status: 'active' });
  });
});
