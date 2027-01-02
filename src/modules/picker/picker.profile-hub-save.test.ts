import mongoose from 'mongoose';

const STORE_ID = '6b34cbde32376441892de1ec';
const pickerId = new mongoose.Types.ObjectId().toString();

const state: {
  user: Record<string, unknown> | null;
  updates: Record<string, unknown> | null;
} = {
  user: null,
  updates: null,
};

const resolveWarehouseKey = jest.fn();
const findWorkLocationByHubRef = jest.fn();
const ensureOperationalHubs = jest.fn();

jest.mock('./picker.models', () => ({
  PickerUser: {
    findById: () => ({
      select: () => ({ lean: async () => state.user }),
      lean: async () => state.user,
    }),
    findByIdAndUpdate: (_id: string, updates: Record<string, unknown>) => {
      state.updates = updates;
      state.user = { ...(state.user || {}), ...updates };
      return { lean: async () => state.user };
    },
  },
  PickerDocument: {
    find: () => ({
      select: () => ({ lean: async () => [] }),
    }),
  },
  PickerWorkLocation: {},
  PickerTrainingVideo: {},
  PICKER_DOCUMENT_TYPES: [],
  PICKER_TWO_SIDED_DOCUMENT_TYPES: [],
  deriveDeliveryMode: () => 'standard',
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: { findOne: () => ({ lean: async () => null }) },
  PickerKitAcknowledgement: {},
  KIT_ITEMS: [],
  ONBOARDING_STEP_KEYS: [],
  ONBOARDING_STEP_LABELS: {},
}));

jest.mock('./picker.hub', () => ({
  ensureOperationalHubs: (...args: unknown[]) => ensureOperationalHubs(...args),
  resolveWarehouseKey: (...args: unknown[]) => resolveWarehouseKey(...args),
  findWorkLocationByHubRef: (...args: unknown[]) => findWorkLocationByHubRef(...args),
}));

jest.mock('../store/dark-store.model', () => ({ DarkStore: {} }));
jest.mock('../../utils/publicUserId', () => ({
  claimPublicId: async () => 'RDR-1',
  needsSequentialPublicId: () => false,
}));
jest.mock('./picker.cash.service', () => ({ getCashInHand: async () => 0 }));
jest.mock('./picker.upload.service', () => ({ storeKycDocument: jest.fn() }));
jest.mock('../orders/fulfillment.service', () => ({ DEFAULT_HUB_KEY: 'DS-Adyar-01' }));
jest.mock('./picker.config', () => ({
  pickerConfig: { minRatedTripsForRating: 5 },
  toApiAccountStatus: (s: string) => String(s || '').toLowerCase(),
  VEHICLE_LABELS: { bike: 'Bike' },
  workerHubIsLocked: () => false,
}));

import { updateRiderProfile } from './picker.profile.service';

describe('updateRiderProfile hub save', () => {
  beforeEach(() => {
    state.user = {
      _id: pickerId,
      uniqueId: 'RDR-1',
      name: 'Rider',
      status: 'PENDING',
      approvedAt: null,
      currentLocationId: null,
      vehicleType: 'bike',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    state.updates = null;
    ensureOperationalHubs.mockResolvedValue(undefined);
    resolveWarehouseKey.mockReset();
    findWorkLocationByHubRef.mockReset();
  });

  it('accepts the listed Adyar dark-store ObjectId and stores the canonical code', async () => {
    resolveWarehouseKey.mockResolvedValue('DS-01');
    findWorkLocationByHubRef.mockResolvedValue({
      warehouseKey: STORE_ID,
      name: 'Adyar',
      isActive: true,
      type: 'darkstore',
    });

    const dto = await updateRiderProfile(pickerId, { hubId: STORE_ID });

    expect(findWorkLocationByHubRef).toHaveBeenCalledWith(STORE_ID);
    expect(state.updates).toMatchObject({
      currentLocationId: 'DS-01',
      locationType: 'darkstore',
    });
    expect(dto.hub.id).toBe('DS-01');
  });

  it('still rejects a hub id that does not resolve to a work location', async () => {
    resolveWarehouseKey.mockResolvedValue('DS-99');
    findWorkLocationByHubRef.mockResolvedValue(null);

    await expect(updateRiderProfile(pickerId, { hubId: 'missing-hub' })).rejects.toMatchObject({
      statusCode: 404,
      message: 'Hub #missing-hub not found',
    });
    expect(state.updates).toBeNull();
  });
});
