import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';

const kit: { user: Record<string, unknown> | null; updates: unknown[]; created: number } = {
  user: null,
  updates: [],
  created: 0,
};

jest.mock('./picker.models', () => ({
  PickerUser: {
    findById: () => ({
      select: () => ({ lean: async () => kit.user }),
    }),
    findByIdAndUpdate: async (_id: string, update: unknown) => {
      kit.updates.push(update);
      return {};
    },
  },
  PickerDocument: {},
  PickerWorkLocation: {
    findOne: () => ({
      select: () => ({ lean: async () => ({ isActive: true }) }),
    }),
  },
  PickerTrainingVideo: {},
  PICKER_DOCUMENT_TYPES: [],
  PICKER_TWO_SIDED_DOCUMENT_TYPES: [],
  deriveDeliveryMode: () => 'bike',
}));

jest.mock('./picker.rider.models', () => ({
  KIT_ITEMS: ['bag', 'tshirt', 'id', 'helmet'],
  ONBOARDING_STEP_KEYS: [],
  ONBOARDING_STEP_LABELS: {},
  PickerOnboardingApplication: {},
  PickerKitAcknowledgement: {
    findOne: async () => null,
    create: async (doc: { items: string[]; acknowledgedAt: Date }) => {
      kit.created += 1;
      return doc;
    },
  },
}));

jest.mock('./picker.hub', () => ({
  ensureOperationalHubs: async () => undefined,
  resolveWarehouseKey: async (raw?: string | null) => {
    const value = String(raw || '').trim();
    return value || null;
  },
  findWorkLocationByHubRef: async () => ({ isActive: true, warehouseKey: 'hub-a' }),
}));

jest.mock('../store/dark-store.model', () => ({ DarkStore: {} }));
jest.mock('../../utils/publicUserId', () => ({ claimPublicId: async () => '', needsSequentialPublicId: () => false }));
jest.mock('./picker.cash.service', () => ({ getCashInHand: async () => 0 }));
jest.mock('./picker.upload.service', () => ({ storeKycDocument: async () => ({}) }));
jest.mock('../orders/fulfillment.service', () => ({ DEFAULT_HUB_KEY: 'adyar' }));

import { acknowledgeKit } from './picker.profile.service';

const pickerId = new mongoose.Types.ObjectId().toString();
const items = ['bag', 'tshirt', 'id', 'helmet'];

describe('acknowledgeKit hub lock', () => {
  beforeEach(() => {
    kit.user = null;
    kit.updates = [];
    kit.created = 0;
  });

  it('rejects a hub change after approval', async () => {
    kit.user = { status: 'ACTIVE', approvedAt: new Date(), currentLocationId: 'hub-a' };
    await expect(acknowledgeKit(pickerId, { items, hubId: 'hub-b' })).rejects.toMatchObject({
      code: 'HUB_CHANGE_LOCKED',
      statusCode: 403,
    });
    expect(kit.created).toBe(0);
    expect(kit.updates).toHaveLength(0);
  });

  it('still records the kit when the approved worker keeps the stored hub', async () => {
    kit.user = { status: 'ACTIVE', currentLocationId: 'hub-a' };
    const result = await acknowledgeKit(pickerId, { items });
    expect(result.hubId).toBe('hub-a');
    expect(result.acknowledged).toBe(true);
    expect(kit.updates).toEqual([{ $set: { currentLocationId: 'hub-a' } }]);
  });

  it('lets a worker who is still onboarding choose a hub', async () => {
    kit.user = { status: 'PENDING', approvedAt: null, currentLocationId: 'hub-a' };
    const result = await acknowledgeKit(pickerId, { items, hubId: 'hub-b' });
    expect(result.hubId).toBe('hub-b');
    expect(kit.updates).toEqual([{ $set: { currentLocationId: 'hub-b' } }]);
  });

  it('uses AppError so the route can return HUB_CHANGE_LOCKED', async () => {
    kit.user = { status: 'ACTIVE', currentLocationId: 'hub-a' };
    try {
      await acknowledgeKit(pickerId, { items, hubId: 'hub-b' });
      throw new Error('expected lock');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
    }
  });
});
