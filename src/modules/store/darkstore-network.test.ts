import { DARKSTORE_SPACING_KM, coveringDarkStore, haversineKm, nearestDarkStore, spacingConflictMessage } from './darkstore-network';

const chennai = { id: 'a', code: 'DS-01', name: 'Adyar', lat: 13.0067, lng: 80.2571 };

describe('dark store spacing', () => {
  it('treats about 5.6 km north as far enough', () => {
    const km = haversineKm(chennai.lat, chennai.lng, chennai.lat + 0.05, chennai.lng);
    expect(km).toBeGreaterThan(DARKSTORE_SPACING_KM);
    expect(nearestDarkStore(chennai.lat + 0.05, chennai.lng, [chennai])!.distanceKm).toBeGreaterThanOrEqual(DARKSTORE_SPACING_KM);
  });

  it('flags a store about 2.2 km away', () => {
    const hit = nearestDarkStore(chennai.lat + 0.02, chennai.lng, [chennai]);
    expect(hit!.distanceKm).toBeLessThan(DARKSTORE_SPACING_KM);
    expect(spacingConflictMessage(hit!.store.code, hit!.store.name, hit!.distanceKm)).toContain('DS-01');
    expect(spacingConflictMessage(hit!.store.code, hit!.store.name, hit!.distanceKm)).toContain('5 km');
  });

  it('ignores the store being edited', () => {
    expect(nearestDarkStore(chennai.lat, chennai.lng, [chennai], chennai.id)).toBeNull();
  });

  it('gives a customer to the nearest dark store whose 5 km radius covers them', () => {
    const nearby = { id: 'b', code: 'DS-02', name: 'T Nagar', lat: chennai.lat + 0.03, lng: chennai.lng, serviceRadius: 5 };
    const covered = coveringDarkStore(chennai.lat + 0.01, chennai.lng, [chennai, nearby]);
    expect(covered?.store.code).toBe('DS-01');
    expect(coveringDarkStore(chennai.lat + 0.08, chennai.lng, [chennai, nearby])).toBeNull();
  });
});
