import { assessClockLocation } from './picker.location';

const hub = { hubLatitude: 13.0067, hubLongitude: 80.2206, hubName: 'Adyar Darkstore', geofenceM: 200 };

describe('assessClockLocation', () => {
  it('asks for GPS when no coordinates are passed', () => {
    expect(assessClockLocation({ ...hub, latitude: null, longitude: null })).toMatchObject({
      locationStatus: 'no_location',
      onSite: false,
      blocker: 'Turn on Location/GPS to start your shift.',
    });
  });

  it('allows the start when the hub has no pin', () => {
    const result = assessClockLocation({
      latitude: 13.0067,
      longitude: 80.2206,
      accuracyM: 12,
      hubLatitude: null,
      hubLongitude: null,
      geofenceM: 200,
    });
    expect(result.locationStatus).toBe('hub_unconfigured');
    expect(result.blocker).toBeNull();
  });

  it('rejects a fix wider than the fence instead of calling the picker outside', () => {
    const result = assessClockLocation({ ...hub, latitude: 13.02, longitude: 80.24, accuracyM: 1800 });
    expect(result.locationStatus).toBe('poor_accuracy');
    expect(result.blocker).toMatch(/GPS accuracy is too low/);
    expect(result.distanceM).toBeNull();
  });

  it('accepts a precise fix inside the fence and reports distance', () => {
    const result = assessClockLocation({ ...hub, latitude: 13.0068, longitude: 80.2207, accuracyM: 15 });
    expect(result.locationStatus).toBe('inside');
    expect(result.onSite).toBe(true);
    expect(result.distanceM).toBeLessThan(200);
  });

  it('reports how far a precise fix is from the hub', () => {
    const result = assessClockLocation({ ...hub, latitude: 13.05, longitude: 80.22, accuracyM: 20 });
    expect(result.locationStatus).toBe('outside');
    expect(result.blocker).toMatch(/You are \d+ m from Adyar Darkstore/);
  });

  it('flags the Android emulator default in California as far from Adyar, not a metres/km mix-up', () => {
    const result = assessClockLocation({
      latitude: 37.421998,
      longitude: -122.084,
      accuracyM: 5,
      hubLatitude: 13.0067,
      hubLongitude: 80.2206,
      hubName: 'Adyar Store -1',
      geofenceM: 200,
    });
    expect(result.locationStatus).toBe('outside');
    expect(result.distanceM).toBeGreaterThan(13_000_000);
    expect(result.distanceM).toBeLessThan(15_000_000);
    expect(result.blocker).toMatch(/km from Adyar Store -1/);
    expect(result.blocker).not.toMatch(/Move within 200 m/);
  });

  it('treats a fix on the Lattice Bridge Road pin as on site', () => {
    const result = assessClockLocation({
      latitude: 13.0067,
      longitude: 80.2206,
      accuracyM: 5,
      hubLatitude: 13.0067,
      hubLongitude: 80.2206,
      hubName: 'Adyar Store -1',
      geofenceM: 200,
    });
    expect(result).toMatchObject({ locationStatus: 'inside', onSite: true, distanceM: 0 });
  });

  it('reads numeric strings the same way as numbers', () => {
    const result = assessClockLocation({
      ...hub,
      latitude: '13.0067',
      longitude: '80.2206',
      accuracyM: '10',
    });
    expect(result.locationStatus).toBe('inside');
  });
});