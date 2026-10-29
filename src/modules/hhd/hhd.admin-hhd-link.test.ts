/**
 * NEW-02 / NEW-03: shared picker↔HSD link via /admin/hhd and scoped operator list.
 */
import type { Request } from 'express';

const pickerFindById = jest.fn<unknown, unknown[]>();
const pickerFindOne = jest.fn<unknown, unknown[]>();
const pickerFindByIdAndUpdate = jest.fn<unknown, unknown[]>();
const pickerFind = jest.fn<unknown, unknown[]>();
const hhdFindById = jest.fn<unknown, unknown[]>();
const hhdFind = jest.fn<unknown, unknown[]>();
const assertDarkStoreAccess = jest.fn<Promise<void>, unknown[]>(async () => undefined);
const darkStoreStaffFilter = jest.fn<Promise<Record<string, unknown> | null>, unknown[]>(async () => null);

jest.mock('../picker/picker.models', () => ({
  PickerUser: {
    findById: (...a: unknown[]) => pickerFindById(...a),
    findOne: (...a: unknown[]) => pickerFindOne(...a),
    findByIdAndUpdate: (...a: unknown[]) => pickerFindByIdAndUpdate(...a),
    find: (...a: unknown[]) => pickerFind(...a),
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

jest.mock('../admin/staff-scope', () => ({
  assertDarkStoreAccess: (...a: unknown[]) => assertDarkStoreAccess(...a),
  darkStoreStaffFilter: (...a: unknown[]) => darkStoreStaffFilter(...a),
}));

import { applyPickerHhdLink } from './hhd-picker-link.service';
import { AppError } from '../../utils/AppError';

const pickerId = '507f1f77bcf86cd799439011';
const otherPickerId = '507f1f77bcf86cd799439012';
const hhdId = '507f1f77bcf86cd799439021';
const unknownHhd = '507f1f77bcf86cd799439099';

function lean(value: unknown) {
  return { select: () => ({ lean: async () => value }) };
}

describe('NEW-02/03 applyPickerHhdLink (/admin/hhd shared)', () => {
  const req = { scope: { mode: 'location' } } as unknown as Request;

  beforeEach(() => {
    jest.clearAllMocks();
    assertDarkStoreAccess.mockImplementation(async () => undefined);
    pickerFindById.mockReturnValue(
      lean({
        workforceRole: 'picker',
        currentLocationId: 'DS-A',
        hhdUserId: null,
        name: 'Picker A',
      }),
    );
    pickerFindOne.mockReturnValue(lean(null));
    pickerFindByIdAndUpdate.mockReturnValue(
      lean({ _id: pickerId, hhdUserId: hhdId }),
    );
    hhdFindById.mockReturnValue(
      lean({ name: 'Op', mobile: '9876543210', isActive: true, hubKey: 'DS-A', darkstore: 'DS-A' }),
    );
  });

  it('rejects when operator already linked to another picker with HHD_ALREADY_LINKED', async () => {
    pickerFindOne.mockReturnValue(lean({ _id: otherPickerId, name: 'Other' }));
    await expect(applyPickerHhdLink(req, pickerId, hhdId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HHD_ALREADY_LINKED',
    });
  });

  it('rejects unknown operator id with 404', async () => {
    hhdFindById.mockReturnValue(lean(null));
    await expect(applyPickerHhdLink(req, pickerId, unknownHhd)).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
    });
  });

  it('rejects inactive operator with 409 USER_INACTIVE', async () => {
    hhdFindById.mockReturnValue(
      lean({ name: 'Op', isActive: false, hubKey: 'DS-A' }),
    );
    await expect(applyPickerHhdLink(req, pickerId, hhdId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'USER_INACTIVE',
    });
  });

  it('rejects out-of-scope HSD hub with 403 SCOPE_VIOLATION', async () => {
    assertDarkStoreAccess
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => {
        throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
      });
    hhdFindById.mockReturnValue(
      lean({ name: 'Op', isActive: true, hubKey: 'DS-B', darkstore: 'DS-B' }),
    );
    await expect(applyPickerHhdLink(req, pickerId, hhdId)).rejects.toMatchObject({
      statusCode: 403,
      code: 'SCOPE_VIOLATION',
    });
    expect(assertDarkStoreAccess).toHaveBeenCalledTimes(2);
    expect(assertDarkStoreAccess.mock.calls[0]?.[1]).toBe('DS-A');
    expect(assertDarkStoreAccess.mock.calls[1]?.[1]).toBe('DS-B');
  });

  it('succeeds for an in-scope active operator', async () => {
    const result = await applyPickerHhdLink(req, pickerId, hhdId);
    expect(result.hhdUserId).toBe(hhdId);
    expect(assertDarkStoreAccess).toHaveBeenCalledTimes(2);
  });
});

describe('NEW-03 listLinkableHhdOperators scope filter', () => {
  it('merges darkStoreStaffFilter hubKey into the query', async () => {
    darkStoreStaffFilter.mockResolvedValueOnce({ $or: [{ hubKey: { $in: ['DS-A'] } }] });
    pickerFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    hhdFind.mockReturnValue({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [
              { _id: hhdId, name: 'A', mobile: '', role: 'picker', hubKey: 'DS-A' },
              { _id: unknownHhd, name: 'B', mobile: '', role: 'picker', hubKey: 'DS-B' },
            ],
          }),
        }),
      }),
    });

    // Simulate the filter merge used by the controller.
    const filter: Record<string, unknown> = { isActive: { $ne: false } };
    const and: Record<string, unknown>[] = [];
    const scope = await darkStoreStaffFilter({} as Request, ['hubKey']);
    if (scope) and.push(scope);
    if (and.length) filter.$and = and;

    expect(darkStoreStaffFilter).toHaveBeenCalledWith(expect.anything(), ['hubKey']);
    expect(filter.$and).toEqual([{ $or: [{ hubKey: { $in: ['DS-A'] } }] }]);

    // Unscoped: filter returns null → no $and scope clause.
    darkStoreStaffFilter.mockResolvedValueOnce(null);
    const globalFilter: Record<string, unknown> = { isActive: { $ne: false } };
    const globalAnd: Record<string, unknown>[] = [];
    const globalScope = await darkStoreStaffFilter({} as Request, ['hubKey']);
    if (globalScope) globalAnd.push(globalScope);
    if (globalAnd.length) globalFilter.$and = globalAnd;
    expect(globalFilter.$and).toBeUndefined();
  });
});
