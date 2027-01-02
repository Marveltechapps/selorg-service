/**
 * Phase 29 used to hard-code the default hub's name ("Adyar Darkstore") on the
 * profile path. That hid dashboard renames, so the name now always comes from
 * PickerWorkLocation, which the admin dark-store editor keeps in sync.
 */
const ensureOperationalHubs = jest.fn();
const resolveWarehouseKey = jest.fn();
const workLocFindOne = jest.fn();
const findById = jest.fn();
const getCashInHand = jest.fn();
const docFind = jest.fn();

jest.mock('./picker.models', () => ({
  PickerUser: { findById: (...args: unknown[]) => findById(...args) },
  PickerDocument: { find: (...args: unknown[]) => docFind(...args) },
  PickerWorkLocation: { findOne: (...args: unknown[]) => workLocFindOne(...args) },
  PICKER_DOCUMENT_TYPES: ['aadhaar', 'pan', 'license'],
  PICKER_TWO_SIDED_DOCUMENT_TYPES: ['aadhaar'],
  deriveDeliveryMode: () => 'standard',
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: { findOne: jest.fn() },
  PickerKitAcknowledgement: {},
  KIT_ITEMS: [],
  ONBOARDING_STEP_KEYS: [],
  ONBOARDING_STEP_LABELS: {},
}));

jest.mock('./picker.hub', () => ({
  ensureOperationalHubs: (...args: unknown[]) => ensureOperationalHubs(...args),
  resolveWarehouseKey: (...args: unknown[]) => resolveWarehouseKey(...args),
  findWorkLocationByHubRef: async (raw?: string | null) => {
    const value = String(raw || '').trim();
    if (!value) return null;
    const query = workLocFindOne({ warehouseKey: value });
    if (query && typeof query.select === 'function') return query.select().lean();
    if (query && typeof query.lean === 'function') return query.lean();
    return query ?? null;
  },
}));

jest.mock('./picker.cash.service', () => ({
  getCashInHand: (...args: unknown[]) => getCashInHand(...args),
}));

jest.mock('../../utils/publicUserId', () => ({
  needsSequentialPublicId: () => false,
  claimPublicId: jest.fn(),
}));

jest.mock('../store/dark-store.model', () => ({ DarkStore: {} }));
jest.mock('./picker.upload.service', () => ({ storeKycDocument: jest.fn() }));
jest.mock('../orders/fulfillment.service', () => ({ DEFAULT_HUB_KEY: 'DS-Adyar-01' }));
jest.mock('./picker.config', () => ({
  pickerConfig: { minRatedTripsForRating: 5 },
  toApiAccountStatus: (s: string) => String(s || '').toLowerCase(),
  VEHICLE_LABELS: { bike: 'Bike' },
  workerHubIsLocked: () => false,
}));

import { getRiderProfile } from './picker.profile.service';

const PICKER_ID = '507f1f77bcf86cd799439011';

describe('resolveHub reads the default hub from PickerWorkLocation', () => {
  beforeEach(() => {
    ensureOperationalHubs.mockResolvedValue(undefined);
    resolveWarehouseKey.mockResolvedValue('DS-Adyar-01');
    getCashInHand.mockResolvedValue(0);
    workLocFindOne.mockReset();
    docFind.mockReturnValue({
      select: () => ({
        lean: () =>
          Promise.resolve([
            { type: 'aadhaar', side: 'front', status: 'approved' },
            { type: 'aadhaar', side: 'back', status: 'approved' },
            { type: 'pan', status: 'approved' },
            { type: 'license', status: 'approved' },
          ]),
      }),
    });
  });

  it('returns the dashboard name for DEFAULT_HUB_KEY, not a hard-coded one', async () => {
    workLocFindOne.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve({ warehouseKey: 'DS-Adyar-01', name: 'Adyar Hub (renamed)' }) }),
    });
    const dto = await getRiderProfile(PICKER_ID, {
      _id: PICKER_ID,
      uniqueId: 'RDR-1',
      name: 'R',
      status: 'ACTIVE',
      isOnline: true,
      onlineSince: null,
      vehicleType: 'bike',
      deliveryMode: 'standard',
      currentLocationId: 'DS-Adyar-01',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      totalTrips: 0,
      onTimeDeliveries: 0,
      lateDeliveries: 0,
      ratingSum: 0,
      ratingCount: 0,
    });
    expect(workLocFindOne).toHaveBeenCalledWith({ warehouseKey: 'DS-Adyar-01' });
    expect(dto.hub).toEqual({ id: 'DS-Adyar-01', name: 'Adyar Hub (renamed)' });
  });
});
