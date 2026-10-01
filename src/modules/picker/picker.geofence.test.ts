import { AppError } from '../../utils/AppError';
import { assertInsideGeofence, evaluateGeofence, formatApproxDistance, HubGeofence } from './picker.geofence';

const hub: HubGeofence = {
  warehouseKey: 'TEST-HUB',
  name: 'Adyar Darkstore',
  latitude: 13.0063,
  longitude: 80.2571,
  radiusM: 200,
};

/** Point `metres` due north of the hub (1° latitude ≈ 111,195 m). */
const north = (metres: number) => ({ latitude: hub.latitude! + metres / 111195, longitude: hub.longitude! });

const codeOf = (fn: () => void) => {
  try { fn(); } catch (e) { return (e as AppError).code; }
  return null;
};

describe('evaluateGeofence', () => {
  it('allows an accurate fix inside the radius', () => {
    const r = evaluateGeofence(hub, north(50), 12, 100);
    expect(r.status).toBe('inside');
    expect(r.distanceM).toBeGreaterThanOrEqual(49);
    expect(r.distanceM).toBeLessThanOrEqual(51);
    expect(r.message).toBeNull();
  });

  it('reports distance and hub name when outside', () => {
    const r = evaluateGeofence(hub, north(3900), 15, 100);
    expect(r.status).toBe('outside');
    expect(r.message).toBe('You are approximately 3.9 km from Adyar Darkstore. Move closer to start your shift.');
    expect(evaluateGeofence(hub, north(420), 15, 100).message)
      .toBe('You are approximately 420 m from Adyar Darkstore. Move closer to start your shift.');
  });

  it('asks for a better fix when accuracy is poor and the result is ambiguous', () => {
    const r = evaluateGeofence(hub, north(150), 400, 100);
    expect(r.status).toBe('poor_accuracy');
    expect(r.message).toBe('GPS accuracy is too low. Please wait a few seconds and try again.');
    expect(r.accuracyM).toBe(400);
  });

  it('still decides with poor accuracy when the whole uncertainty circle is on one side', () => {
    const wide = { ...hub, radiusM: 5000 };
    expect(evaluateGeofence(wide, north(100), 300, 100).status).toBe('inside');
    expect(evaluateGeofence(hub, north(12000), 2000, 100).status).toBe('outside');
  });

  it('never reports "off site" for a hub without coordinates', () => {
    const r = evaluateGeofence({ ...hub, latitude: null, longitude: null }, north(10), 5, 100);
    expect(r.status).toBe('hub_unconfigured');
    expect(r.message).toContain('Adyar Darkstore location is not configured');
    expect(evaluateGeofence(null, north(10), 5).status).toBe('hub_unconfigured');
  });

  it('flags a missing fix', () => {
    expect(evaluateGeofence(hub, undefined).status).toBe('no_location');
    expect(evaluateGeofence(hub, { latitude: 0, longitude: 0 }).status).toBe('no_location');
  });

  it('treats a missing accuracy as not poor (legacy clients)', () => {
    expect(evaluateGeofence(hub, north(100)).status).toBe('inside');
  });

  it('uses the boundary inclusively', () => {
    expect(evaluateGeofence({ ...hub, radiusM: 1000 }, north(1000), 5, 100).status).toBe('inside');
  });
});

describe('assertInsideGeofence', () => {
  it('maps each status to its API error code', () => {
    expect(codeOf(() => assertInsideGeofence(evaluateGeofence(hub, north(10), 5, 100)))).toBeNull();
    expect(codeOf(() => assertInsideGeofence(evaluateGeofence(hub, north(900), 5, 100)))).toBe('OUTSIDE_GEOFENCE');
    expect(codeOf(() => assertInsideGeofence(evaluateGeofence(hub, north(150), 500, 100)))).toBe('GPS_ACCURACY_LOW');
    expect(codeOf(() => assertInsideGeofence(evaluateGeofence(hub, undefined)))).toBe('LOCATION_REQUIRED');
    expect(codeOf(() => assertInsideGeofence(evaluateGeofence(null, north(1))))).toBe('HUB_LOCATION_MISSING');
  });
});

describe('formatApproxDistance', () => {
  it('rounds metres to 10 and switches to km from 1 km', () => {
    expect(formatApproxDistance(3)).toBe('10 m');
    expect(formatApproxDistance(236)).toBe('240 m');
    expect(formatApproxDistance(12745)).toBe('12.7 km');
  });
});
