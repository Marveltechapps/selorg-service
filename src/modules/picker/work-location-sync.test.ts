const updateOne = jest.fn();
const emitToHubRiders = jest.fn();

jest.mock('./picker.models', () => ({
  PickerWorkLocation: { updateOne: (...args: unknown[]) => updateOne(...args) },
}));
jest.mock('../../services/realtime.service', () => ({
  emitToHubRiders: (...args: unknown[]) => emitToHubRiders(...args),
}));

import {
  deactivateDarkStoreWorkLocation,
  syncDarkStoreWorkLocation,
  workLocationUpdate,
} from './work-location-sync';

const flush = () => new Promise((r) => setImmediate(r));

describe('dark store → PickerWorkLocation sync', () => {
  beforeEach(() => {
    updateOne.mockReset().mockResolvedValue({});
    emitToHubRiders.mockReset();
  });

  it('copies name, address and the moved map pin', () => {
    expect(workLocationUpdate({
      _id: 'abc',
      name: 'Velachery DS',
      isActive: true,
      location: { coordinates: [80.22, 12.98] },
      address: { line1: '1 Main Rd', city: 'Chennai', state: 'TN' },
    })).toEqual({
      name: 'Velachery DS',
      address: '1 Main Rd, Chennai, TN',
      type: 'darkstore',
      isActive: true,
      coordinates: { latitude: 12.98, longitude: 80.22 },
      geo: { type: 'Point', coordinates: [80.22, 12.98] },
    });
  });

  it('carries a deactivated store through as inactive', () => {
    expect(workLocationUpdate({ _id: 'x', name: 'Old', isActive: false }).isActive).toBe(false);
  });

  it('upserts by warehouseKey and notifies the hub room on dashboard edits', async () => {
    await syncDarkStoreWorkLocation(
      { _id: 'abc', name: 'DS', location: { coordinates: [80, 13] } },
      { notify: true },
    );
    await flush();
    expect(updateOne).toHaveBeenCalledWith(
      { warehouseKey: 'abc' },
      { $set: expect.objectContaining({ name: 'DS', coordinates: { latitude: 13, longitude: 80 } }) },
      { upsert: true },
    );
    expect(emitToHubRiders).toHaveBeenCalledWith('abc', 'hub:updated', expect.objectContaining({ hubId: 'abc' }));
  });

  it('does not notify on the background list sync', async () => {
    await syncDarkStoreWorkLocation({ _id: 'abc', name: 'DS' });
    await flush();
    expect(emitToHubRiders).not.toHaveBeenCalled();
  });

  it('deactivates the hub when the dark store is deleted', async () => {
    await deactivateDarkStoreWorkLocation('abc');
    await flush();
    expect(updateOne).toHaveBeenCalledWith({ warehouseKey: 'abc' }, { $set: { isActive: false } });
    expect(emitToHubRiders).toHaveBeenCalledWith('abc', 'hub:updated', expect.objectContaining({ isActive: false }));
  });
});
