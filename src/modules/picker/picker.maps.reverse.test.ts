jest.mock('../../services/geocoding.service', () => ({
  reverseGeocode: jest.fn(),
  geocodeAddress: jest.fn(),
  fetchDrivingRoute: jest.fn(),
}));

import { reverseGeocode } from '../../services/geocoding.service';
import { reversePlace } from './picker.maps.controller';

const reverse = reverseGeocode as jest.Mock;

function run(query: Record<string, unknown>) {
  const req = { query } as never;
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  const next = jest.fn();
  return reversePlace(req, res as never, next).then(() => ({ res, next }));
}

describe('picker reverse geocode', () => {
  beforeEach(() => reverse.mockReset());

  it('returns the street, area, city, and PIN from the geocoder', async () => {
    reverse.mockResolvedValue({
      line1: 'Lattice Bridge Road',
      line2: 'Adyar',
      city: 'Chennai',
      state: 'Tamil Nadu',
      pincode: '600020',
      formattedAddress: 'Lattice Bridge Road, Adyar, Chennai, Tamil Nadu 600020',
    });
    const { res } = await run({ lat: 13.0067, lng: 80.2206 });
    expect(res.statusCode).toBe(200);
    expect((res.body as { data: { street: string; area: string; pincode: string } }).data).toMatchObject({
      street: 'Lattice Bridge Road',
      area: 'Adyar',
      city: 'Chennai',
      pincode: '600020',
    });
  });

  it('does not invent an address when geocoding fails', async () => {
    reverse.mockResolvedValue(null);
    const { res } = await run({ lat: 13.0067, lng: 80.2206 });
    expect(res.statusCode).toBe(503);
    expect(JSON.stringify(res.body)).toMatch(/GEOCODE_UNAVAILABLE/);
  });
});
