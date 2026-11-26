/**
 * Hub-scoped online rider listing — unrelated dark stores must not get offers.
 */
const findMock = jest.fn();

jest.mock('../modules/picker/picker.models', () => ({
  PickerUser: {
    find: (...args: unknown[]) => findMock(...args),
  },
  deriveDeliveryMode: (vehicleType: string) =>
    vehicleType === 'auto' || vehicleType === 'ev_auto' ? 'bulk' : 'standard',
}));

jest.mock('../modules/picker/picker.hub', () => ({
  resolveWarehouseKey: jest.fn(
    async (
      raw: string | null | undefined,
      opts?: { fallbackToDefault?: boolean },
    ) => {
      const v = String(raw || '').trim();
      if (v === 'adyar-oid' || v === 'DS-Adyar-01') return 'DS-Adyar-01';
      if (v === 't-nagar-oid' || v === 'DS-TNagar-01') return 'DS-TNagar-01';
      if (!v) return opts?.fallbackToDefault === false ? null : 'DS-Adyar-01';
      // Unresolved orphan keys: only default when fallback is allowed.
      if (opts?.fallbackToDefault === false) return null;
      return 'DS-Adyar-01';
    },
  ),
}));

import { listOnlineRiderIds } from './riderAssignment.notifier';

function leanQuery(rows: unknown[]) {
  return {
    select: () => ({
      lean: async () => rows,
    }),
  };
}

describe('listOnlineRiderIds hub scoping', () => {
  beforeEach(() => {
    findMock.mockReset();
  });

  it('returns only online riders whose hub matches the order hub', async () => {
    findMock.mockReturnValue(
      leanQuery([
        { _id: 'a', vehicleType: 'bike', currentLocationId: 'DS-Adyar-01' },
        { _id: 'b', vehicleType: 'scooter', currentLocationId: 'adyar-oid' },
        { _id: 'c', vehicleType: 'bike', currentLocationId: 'DS-TNagar-01' },
        { _id: 'd', vehicleType: 'auto', currentLocationId: 'DS-Adyar-01' }, // bulk vehicle
        { _id: 'e', vehicleType: 'cycle', currentLocationId: 't-nagar-oid' },
      ]),
    );

    const ids = await listOnlineRiderIds('standard', 'DS-Adyar-01');
    expect(ids.sort()).toEqual(['a', 'b']);
  });

  it('excludes offline filtering is handled by the query; empty hub returns all vehicle matches', async () => {
    findMock.mockReturnValue(
      leanQuery([
        { _id: 'a', vehicleType: 'bike', currentLocationId: 'DS-Adyar-01' },
        { _id: 'c', vehicleType: 'bike', currentLocationId: 'DS-TNagar-01' },
      ]),
    );

    const ids = await listOnlineRiderIds('standard');
    expect(ids.sort()).toEqual(['a', 'c']);
  });

  it('does not treat unresolved rider hubs as the default dark store', async () => {
    findMock.mockReturnValue(
      leanQuery([
        { _id: 'a', vehicleType: 'bike', currentLocationId: 'DS-Adyar-01' },
        { _id: 'orphan', vehicleType: 'bike', currentLocationId: 'DS-ORPHAN-XYZ' },
      ]),
    );

    const ids = await listOnlineRiderIds('standard', 'DS-Adyar-01');
    expect(ids).toEqual(['a']);
  });
});
