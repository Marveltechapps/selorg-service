import mongoose from 'mongoose';

const delay = { ms: -1 };
const save = jest.fn(async () => undefined);
const updateOne = jest.fn(async (_filter: unknown, _update: unknown) => ({ matchedCount: 1 }));
const docUpdateMany = jest.fn(async (_filter: unknown, _update: unknown) => ({ matchedCount: 1 }));
const appUpdateOne = jest.fn(async (_filter: unknown, _update: unknown) => ({ matchedCount: 1 }));
const findById = jest.fn();
const docFind = jest.fn();
const bankExists = jest.fn();

jest.mock('./picker.config', () => ({
  pickerConfig: {
    get autoApproveAfterMs() { return delay.ms; },
    minRatedTripsForRating: 5,
  },
  toApiAccountStatus: (s: string) => String(s || '').toLowerCase(),
  VEHICLE_LABELS: { bike: 'Bike' },
  workerHubIsLocked: () => false,
}));

jest.mock('./picker.models', () => ({
  PickerUser: {
    findById: (id: unknown) => findById(id),
    updateOne: (filter: unknown, update: unknown) => updateOne(filter, update),
  },
  PickerDocument: {
    find: (query: unknown) => docFind(query),
    updateMany: (filter: unknown, update: unknown) => docUpdateMany(filter, update),
  },
  PickerBankAccount: {
    exists: (...args: unknown[]) => bankExists(...args),
  },
  PickerWorkLocation: {},
  PickerShift: {},
  PickerShiftAssignment: {},
  PickerAttendance: {},
  PickerWallet: {},
  PickerTransaction: {},
  PickerWithdrawalRequest: {},
  PickerDevice: {},
  PickerNotification: {},
  PickerTrainingVideo: {},
  PickerIssue: {},
  PickerSlaConfig: {},
  pickerDisplayRole: () => 'Picker',
  sanitizeEmergencyRelation: (value: unknown) => value,
}));

jest.mock('./picker.rider.models', () => ({
  PickerOnboardingApplication: {
    updateOne: (filter: unknown, update: unknown) => appUpdateOne(filter, update),
  },
}));
jest.mock('../hhd/hhd.models', () => ({}));
jest.mock('../orders/order.model', () => ({}));
jest.mock('../orders/fulfillment.service', () => ({ DEFAULT_HUB_KEY: 'TEST' }));
jest.mock('../../utils/publicUserId', () => ({}));
jest.mock('./picker.upload.service', () => ({}));
jest.mock('./picker.upload', () => ({}));
jest.mock('./picker.ocr', () => ({}));
jest.mock('../../services/realtime.service', () => ({ emitOpsUpdate: jest.fn() }));
jest.mock('./picker.shift.service', () => ({}));
jest.mock('./picker.support.service', () => ({}));
jest.mock('./picker.service', () => ({}));
jest.mock('./picker.break.service', () => ({}));
jest.mock('./picker.pay', () => ({ loadPickerPayPolicy: async () => ({}), otPayForMinutes: () => 0 }));
jest.mock('../hhd/hhd.shift-assign', () => ({ isHhdUserOnShift: async () => false }));

import { autoApproveSubmittedPicker } from './picker.app.service';

const pickerId = new mongoose.Types.ObjectId().toString();
const submittedAt = new Date(Date.now() - 60_000);

function completePicker(overrides: Record<string, unknown> = {}) {
  return {
    _id: pickerId,
    status: 'PENDING',
    workforceRole: 'picker',
    name: 'Picker One',
    dob: new Date('1995-01-01'),
    gender: 'female',
    locationType: 'darkstore',
    currentLocationId: 'hub-1',
    faceVerificationStatus: 'pending',
    faceImageUrl: 'https://cdn.example/face.jpg',
    onboarding: { submittedForReviewAt: submittedAt },
    save,
    ...overrides,
  };
}

describe('autoApproveSubmittedPicker', () => {
  beforeEach(() => {
    delay.ms = -1;
    save.mockClear();
    updateOne.mockClear();
    docUpdateMany.mockClear();
    appUpdateOne.mockClear();
    findById.mockReset();
    docFind.mockReset();
    bankExists.mockReset();
  });

  it('leaves a submitted picker pending when auto-approval is disabled', async () => {
    findById.mockResolvedValue(completePicker());
    await expect(autoApproveSubmittedPicker(pickerId)).resolves.toBe(false);
    expect(findById).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('does not auto-approve a rider even when the demo delay is enabled', async () => {
    delay.ms = 0;
    findById.mockResolvedValue(completePicker({ workforceRole: 'rider' }));
    await expect(autoApproveSubmittedPicker(pickerId)).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('still auto-approves a complete picker when a demo delay is configured', async () => {
    delay.ms = 0;
    findById.mockResolvedValue(completePicker());
    docFind.mockReturnValue({
      select: () => ({
        lean: async () => [{ type: 'aadhaar' }, { type: 'pan' }],
      }),
    });
    bankExists.mockResolvedValue({ _id: 'bank-1' });

    await expect(autoApproveSubmittedPicker(pickerId)).resolves.toBe(true);
    expect(save).toHaveBeenCalled();
    expect(docUpdateMany).toHaveBeenCalled();
    expect(appUpdateOne).toHaveBeenCalled();
  });
});
