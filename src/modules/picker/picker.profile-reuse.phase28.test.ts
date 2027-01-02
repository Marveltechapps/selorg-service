/**
 * Phase 28 — getRiderProfile / getAppProfile reuse auth-loaded lean docs.
 */
const findById = jest.fn();
const ensureOperationalHubs = jest.fn();
const resolveWarehouseKey = jest.fn();
const getCashInHand = jest.fn();
const docFind = jest.fn();
const workLocFindOne = jest.fn();
const onboardingFindOne = jest.fn();

jest.mock('./picker.models', () => ({
  PickerUser: { findById: (...args: unknown[]) => findById(...args) },
  PickerDocument: { find: (...args: unknown[]) => docFind(...args) },
  PickerWorkLocation: { findOne: (...args: unknown[]) => workLocFindOne(...args) },
  PickerShift: {},
  PickerShiftAssignment: {},
  PickerAttendance: {},
  PickerWallet: {},
  PickerTransaction: {},
  PickerWithdrawalRequest: {},
  PickerBankAccount: {},
  PickerDevice: {},
  PickerNotification: {},
  PickerTrainingVideo: {},
  PickerIssue: {},
  PickerSlaConfig: {},
  PICKER_DOCUMENT_TYPES: ['aadhaar', 'pan', 'license'],
  PICKER_TWO_SIDED_DOCUMENT_TYPES: ['aadhaar'],
  deriveDeliveryMode: () => 'standard',
  pickerDisplayRole: () => 'Rider',
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: {
    findOne: (...args: unknown[]) => onboardingFindOne(...args),
  },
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
  workforcePublicPrefix: (role: string) => (role === 'rider' ? 'RDR' : 'PKR'),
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
import { getAppProfile } from './picker.app.service';

const PICKER_ID = '507f1f77bcf86cd799439011';

const baseDoc = {
  _id: PICKER_ID,
  uniqueId: 'RDR-1001',
  name: 'Test Rider',
  email: 'r@example.com',
  phone: '9000000000',
  phoneIsPlaceholder: false,
  photoUri: null,
  status: 'ACTIVE',
  isOnline: true,
  onlineSince: new Date('2026-11-01T00:00:00.000Z'),
  vehicleType: 'bike',
  vehicleRegistrationNumber: 'TN01AB1234',
  deliveryMode: 'standard',
  currentLocationId: 'DS-Adyar-01',
  totalTrips: 10,
  onTimeDeliveries: 8,
  lateDeliveries: 2,
  ratingSum: 45,
  ratingCount: 10,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  workforceRole: 'rider',
};

describe('Phase 28 profile auth reuse', () => {
  beforeEach(() => {
    findById.mockReset();
    ensureOperationalHubs.mockReset().mockResolvedValue(undefined);
    resolveWarehouseKey.mockReset().mockResolvedValue('DS-Adyar-01');
    getCashInHand.mockReset().mockResolvedValue(0);
    docFind.mockReset().mockReturnValue({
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
    const hubLean = { warehouseKey: 'DS-Adyar-01', name: 'Adyar' };
    workLocFindOne.mockReset().mockReturnValue({
      select: () => ({ lean: () => Promise.resolve(hubLean) }),
      lean: () => Promise.resolve(hubLean),
    });
    onboardingFindOne.mockReset();
  });

  it('getRiderProfile skips findById when preload id matches', async () => {
    const dto = await getRiderProfile(PICKER_ID, baseDoc as unknown as Record<string, unknown>);
    expect(findById).not.toHaveBeenCalled();
    expect(dto.id).toBe(PICKER_ID);
    expect(dto.name).toBe('Test Rider');
    expect(dto.isOnline).toBe(true);
  });

  it('getRiderProfile loads findById when preload missing', async () => {
    findById.mockReturnValue({ lean: () => Promise.resolve(baseDoc) });
    await getRiderProfile(PICKER_ID);
    expect(findById).toHaveBeenCalledWith(PICKER_ID);
  });

  it('getAppProfile skips findById when preload id matches', async () => {
    const dto = await getAppProfile(PICKER_ID, baseDoc as unknown as Record<string, unknown>);
    expect(findById).not.toHaveBeenCalled();
    expect(dto.name).toBe('Test Rider');
    expect(dto.status).toBeDefined();
  });
});
