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

import { applyPickerHhdLink, logPickerHhdLinkAudit } from './hhd-picker-link.service';
import { linkPickerUserToHhd } from './hhd.admin.controller';
import { darkStoreStaffFilter } from '../admin/staff-scope';

const pickerId = '507f1f77bcf86cd799439011';
const otherPickerId = '507f1f77bcf86cd799439012';
const hhdA = '507f1f77bcf86cd799439021';
const hhdB = '507f1f77bcf86cd799439022';
const unknownHhd = '507f1f77bcf86cd799439099';

function lean(value: unknown) {
  return { select: () => ({ lean: async () => value }) };
}

function scopedReq(storeIds: string[]): Request {
  return {
    user: {
      _id: 'admin-1',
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
      _id: 'super-1',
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
      return lean(null);
    });
  });

  it('listLinkableHhdOperators scopes hubKey+darkstore+warehouse (not hubKey alone)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../admin/admin-picker-ops.controller.ts'),
      'utf8',
    );
    expect(src).toContain("darkStoreStaffFilter(req, ['hubKey', 'darkstore', 'warehouse'])");
    expect(src).not.toMatch(/darkStoreStaffFilter\(req,\s*\['hubKey'\]\)/);
  });

  it('store-A admin lists darkstore=A operator and excludes darkstore=B', async () => {
    const scope = await darkStoreStaffFilter(scopedReq(['DS-A']), ['hubKey', 'darkstore', 'warehouse']);
    expect(scope).toEqual({
      $or: [
        { hubKey: { $in: ['DS-A'] } },
        { darkstore: { $in: ['DS-A'] } },
        { warehouse: { $in: ['DS-A'] } },
      ],
    });
    const listed = listWithScope([OP_A, OP_B], scope);
    expect(listed.map((r) => String(r._id))).toEqual([hhdA]);
  });

  it('global admin lists both operators', async () => {
    const scope = await darkStoreStaffFilter(globalReq(), ['hubKey', 'darkstore', 'warehouse']);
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

  it('link via linkPickerUserToHhd records exactly one HHD_LINKED audit', async () => {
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
      details: { hhdUserId: hhdA, previousHhdUserId: null },
    });
  });

  it('unlink via linkPickerUserToHhd records exactly one HHD_UNLINKED audit', async () => {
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
      details: { previousHhdUserId: hhdA },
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

  it('logPickerHhdLinkAudit helper writes the expected actions', () => {
    logPickerHhdLinkAudit(scopedReq(['DS-A']), pickerId, {
      pickerId,
      hhdUserId: hhdA,
      hhdName: 'Op',
      hhdMobile: '9',
      previousHhdUserId: null,
    });
    expect(actionLogCreate).toHaveBeenCalledTimes(1);
  });
});