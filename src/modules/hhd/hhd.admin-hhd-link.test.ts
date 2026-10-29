/**
 * REG-01 / REG-02: real staff-scope for HSD operator list/link + audit on /admin/hhd link.
 * Mocks models + location registry only; uses real darkStoreStaffFilter / assertDarkStoreAccess.
 */
import fs from 'fs';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';

const pickerFindById = jest.fn<unknown, unknown[]>();
const pickerFindOne = jest.fn<unknown, unknown[]>();
const pickerFindByIdAndUpdate = jest.fn<unknown, unknown[]>();
const pickerFind = jest.fn<unknown, unknown[]>();
const hhdFindById = jest.fn<unknown, unknown[]>();
const hhdFind = jest.fn<unknown, unknown[]>();
const actionLogCreate = jest.fn<Promise<unknown>, unknown[]>(async (doc) => doc);

jest.mock('../locations/location-registry.service', () => ({
  identifiersForKeys: jest.fn(async (keys: string[]) => ({ ids: [...keys], values: [...keys] })),
}));

jest.mock('../picker/picker.models', () => ({
  PickerUser: {
    findById: (...a: unknown[]) => pickerFindById(...a),
    findOne: (...a: unknown[]) => pickerFindOne(...a),
    findByIdAndUpdate: (...a: unknown[]) => pickerFindByIdAndUpdate(...a),
    find: (...a: unknown[]) => pickerFind(...a),
  },
  PickerActionLog: {
    create: (...a: unknown[]) => actionLogCreate(...a),
  },
}));

jest.mock('./hhd.models', () => ({
  HHDUser: {
    findById: (...a: unknown[]) => hhdFindById(...a),
    find: (...a: unknown[]) => hhdFind(...a),
  },
  HHDOrder: {},
  HHDBag: {},
  HHDItem: {},
  HHDRack: {},
}));

import {
  applyPickerHhdLink,
  actorAdminId,
  HHD_OPERATOR_SCOPE_FIELDS,
  logPickerHhdLinkAudit,
  scopeFilterForHhdOperators,
} from './hhd-picker-link.service';
import { linkPickerUserToHhd } from './hhd.admin.controller';

const pickerId = '507f1f77bcf86cd799439011';
const otherPickerId = '507f1f77bcf86cd799439012';
const hhdA = '507f1f77bcf86cd799439021';
const hhdB = '507f1f77bcf86cd799439022';
const hhdWh = '507f1f77bcf86cd799439023';
const unknownHhd = '507f1f77bcf86cd799439099';

function lean(value: unknown) {
  return { select: () => ({ lean: async () => value }) };
}

/** Mirrors authenticateAdmin: JWT puts the actor on `user.userId`, not `_id`. */
function scopedReq(storeIds: string[]): Request {
  return {
    user: {
      userId: 'admin-1',
      email: 'admin@selorg.test',
      scope: {
        mode: 'location',
        types: ['darkstore'],
        storeIds,
        warehouseKeys: [],
      },
    },
    ip: '127.0.0.1',
    headers: { 'user-agent': 'test' },
  } as unknown as Request;
}

function globalReq(): Request {
  return {
    user: {
      userId: 'super-1',
      email: 'super@selorg.test',
      scope: { mode: 'global', types: [], storeIds: [], warehouseKeys: [] },
    },
    ip: '127.0.0.1',
    headers: { 'user-agent': 'test' },
  } as unknown as Request;
}

const OP_A = {
  _id: hhdA,
  name: 'Op A',
  mobile: '9000000001',
  role: 'picker',
  isActive: true,
  hubKey: null,
  darkstore: 'DS-A',
  warehouse: null,
  deviceId: null,
  lastLogin: null,
};
const OP_B = {
  _id: hhdB,
  name: 'Op B',
  mobile: '9000000002',
  role: 'picker',
  isActive: true,
  hubKey: null,
  darkstore: 'DS-B',
  warehouse: null,
  deviceId: null,
  lastLogin: null,
};
/** Store recorded only on warehouse — hubKey/darkstore empty (REG-01 regression case). */
const OP_WAREHOUSE_ONLY = {
  _id: hhdWh,
  name: 'Op Warehouse',
  mobile: '9000000003',
  role: 'picker',
  isActive: true,
  hubKey: null,
  darkstore: null,
  warehouse: 'DS-A',
  deviceId: null,
  lastLogin: null,
};

/** Apply the Mongo $or/$in shape that darkStoreStaffFilter returns. */
function listWithScope(
  ops: Array<Record<string, unknown>>,
  scope: Record<string, unknown> | null,
): Array<Record<string, unknown>> {
  if (!scope) return ops;
  const or = scope.$or as Array<Record<string, { $in?: string[] }>> | undefined;
  if (!or?.length) return ops;
  return ops.filter((doc) =>
    or.some((branch) => {
      const [field, cond] = Object.entries(branch)[0] || [];
      if (!field || !cond?.$in) return false;
      return cond.$in.map(String).includes(String(doc[field] ?? ''));
    }),
  );
}

describe('REG-01 real staff-scope for HSD link/list', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pickerFindOne.mockReturnValue(lean(null));
    pickerFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    pickerFindByIdAndUpdate.mockReturnValue(lean({ _id: pickerId, hhdUserId: hhdA }));
    pickerFindById.mockImplementation((id: unknown) => {
      if (String(id) === pickerId) {
        return lean({
          workforceRole: 'picker',
          currentLocationId: 'DS-A',
          hhdUserId: null,
          name: 'Picker A',
        });
      }
      return lean(null);
    });
    hhdFindById.mockImplementation((id: unknown) => {
      if (String(id) === hhdA) return lean(OP_A);
      if (String(id) === hhdB) return lean(OP_B);
      if (String(id) === hhdWh) return lean(OP_WAREHOUSE_ONLY);
      return lean(null);
    });
  });

  it('list controller uses shared scopeFilterForHhdOperators (not hubKey-only)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../admin/admin-picker-ops.controller.ts'),
      'utf8',
    );
    expect(src).toContain('scopeFilterForHhdOperators');
    expect(HHD_OPERATOR_SCOPE_FIELDS).toEqual(['hubKey', 'darkstore', 'warehouse']);
    // Reverting the list to hubKey-only would drop this import/call.
    expect(src).not.toMatch(/darkStoreStaffFilter\(req,\s*\['hubKey'\]\)/);
  });

  it('store-A admin lists darkstore=A operator and excludes darkstore=B', async () => {
    const scope = await scopeFilterForHhdOperators(scopedReq(['DS-A']));
    expect(scope).toEqual({
      $or: [
        { hubKey: { $in: ['DS-A'] } },
        { darkstore: { $in: ['DS-A'] } },
        { warehouse: { $in: ['DS-A'] } },
      ],
    });
    const listed = listWithScope([OP_A, OP_B, OP_WAREHOUSE_ONLY], scope);
    expect(listed.map((r) => String(r._id))).toEqual([hhdA, hhdWh]);
  });

  it('store-A admin includes warehouse-only operators for DS-A', async () => {
    const scope = await scopeFilterForHhdOperators(scopedReq(['DS-A']));
    const listed = listWithScope([OP_WAREHOUSE_ONLY, OP_B], scope);
    expect(listed.map((r) => String(r._id))).toEqual([hhdWh]);
    expect(listed[0]?.darkstore).toBeNull();
    expect(listed[0]?.warehouse).toBe('DS-A');
  });

  it('hubKey-only filter would hide warehouse-only operators (documents the REG-01 bug)', async () => {
    // If listLinkableHhdOperators ever scopes on hubKey alone, warehouse-only rows vanish.
    const hubOnly = { $or: [{ hubKey: { $in: ['DS-A'] } }] };
    expect(listWithScope([OP_WAREHOUSE_ONLY, OP_A], hubOnly).map((r) => String(r._id))).toEqual([]);
    const full = await scopeFilterForHhdOperators(scopedReq(['DS-A']));
    expect(listWithScope([OP_WAREHOUSE_ONLY, OP_A], full).map((r) => String(r._id))).toEqual([
      hhdWh,
      hhdA,
    ]);
  });

  it('global admin lists both operators', async () => {
    const scope = await scopeFilterForHhdOperators(globalReq());
    expect(scope).toBeNull();
    const listed = listWithScope([OP_A, OP_B], scope);
    expect(listed.map((r) => String(r._id))).toEqual([hhdA, hhdB]);
  });

  it('store-A admin linking store-B operator gets 403 SCOPE_VIOLATION', async () => {
    await expect(applyPickerHhdLink(scopedReq(['DS-A']), pickerId, hhdB)).rejects.toMatchObject({
      statusCode: 403,
      code: 'SCOPE_VIOLATION',
    });
  });

  it('rejects when operator already linked with HHD_ALREADY_LINKED', async () => {
    pickerFindOne.mockReturnValue(lean({ _id: otherPickerId, name: 'Other' }));
    await expect(applyPickerHhdLink(scopedReq(['DS-A']), pickerId, hhdA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HHD_ALREADY_LINKED',
    });
  });

  it('rejects unknown operator id with 404', async () => {
    await expect(applyPickerHhdLink(scopedReq(['DS-A']), pickerId, unknownHhd)).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
    });
  });

  it('rejects inactive operator with 409 USER_INACTIVE', async () => {
    hhdFindById.mockReturnValue(lean({ ...OP_A, isActive: false }));
    await expect(applyPickerHhdLink(scopedReq(['DS-A']), pickerId, hhdA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'USER_INACTIVE',
    });
  });

  it('succeeds for an in-scope active operator', async () => {
    const result = await applyPickerHhdLink(scopedReq(['DS-A']), pickerId, hhdA);
    expect(result.hhdUserId).toBe(hhdA);
  });

  it('succeeds linking a warehouse-only operator in the admin store', async () => {
    const result = await applyPickerHhdLink(scopedReq(['DS-A']), pickerId, hhdWh);
    expect(result.hhdUserId).toBe(hhdWh);
  });
});

describe('REG-02 /admin/hhd link audit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pickerFindOne.mockReturnValue(lean(null));
    pickerFindByIdAndUpdate.mockReturnValue(lean({ _id: pickerId, hhdUserId: hhdA }));
    pickerFindById.mockReturnValue(
      lean({
        workforceRole: 'picker',
        currentLocationId: 'DS-A',
        hhdUserId: hhdA,
        name: 'Picker A',
      }),
    );
    hhdFindById.mockReturnValue(lean(OP_A));
  });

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
    return res as Response & { statusCode?: number; body?: unknown };
  }

  it('link via linkPickerUserToHhd records exactly one HHD_LINKED audit with actor adminId', async () => {
    pickerFindById.mockReturnValue(
      lean({
        workforceRole: 'picker',
        currentLocationId: 'DS-A',
        hhdUserId: null,
        name: 'Picker A',
      }),
    );
    const req = {
      ...scopedReq(['DS-A']),
      params: { pickerUserId: pickerId },
      body: { hhdUserId: hhdA },
    } as unknown as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await linkPickerUserToHhd(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(actionLogCreate).toHaveBeenCalledTimes(1);
    expect(actionLogCreate.mock.calls[0]?.[0]).toMatchObject({
      action: 'HHD_LINKED',
      details: { hhdUserId: hhdA, previousHhdUserId: null, adminId: 'admin-1' },
    });
  });

  it('unlink via linkPickerUserToHhd records exactly one HHD_UNLINKED audit with actor adminId', async () => {
    const req = {
      ...scopedReq(['DS-A']),
      params: { pickerUserId: pickerId },
      body: { hhdUserId: null },
    } as unknown as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await linkPickerUserToHhd(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(actionLogCreate).toHaveBeenCalledTimes(1);
    expect(actionLogCreate.mock.calls[0]?.[0]).toMatchObject({
      action: 'HHD_UNLINKED',
      details: { previousHhdUserId: hhdA, adminId: 'admin-1' },
    });
  });

  it('failed link produces no success audit', async () => {
    hhdFindById.mockReturnValue(lean(OP_B));
    const req = {
      ...scopedReq(['DS-A']),
      params: { pickerUserId: pickerId },
      body: { hhdUserId: hhdB },
    } as unknown as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;
    await linkPickerUserToHhd(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(actionLogCreate).not.toHaveBeenCalled();
  });

  it('AUD-01: actorAdminId reads user.userId from authenticateAdmin (not empty _id)', () => {
    expect(actorAdminId(scopedReq(['DS-A']))).toBe('admin-1');
    // Legacy mistaken shape — _id alone must not be required for a hit when userId is set.
    const onlyUserId = {
      user: { userId: 'from-jwt' },
      headers: {},
    } as unknown as Request;
    expect(actorAdminId(onlyUserId)).toBe('from-jwt');
    const empty = { user: {}, headers: {} } as unknown as Request;
    expect(actorAdminId(empty)).toBeUndefined();
  });

  it('logPickerHhdLinkAudit writes adminId from req.user.userId', () => {
    logPickerHhdLinkAudit(scopedReq(['DS-A']), pickerId, {
      pickerId,
      hhdUserId: hhdA,
      hhdName: 'Op',
      hhdMobile: '9',
      previousHhdUserId: null,
    });
    expect(actionLogCreate).toHaveBeenCalledTimes(1);
    expect(actionLogCreate.mock.calls[0]?.[0]).toMatchObject({
      action: 'HHD_LINKED',
      details: { adminId: 'admin-1' },
    });
  });
});