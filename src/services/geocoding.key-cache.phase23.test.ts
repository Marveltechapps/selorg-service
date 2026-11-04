/**
 * Phase 23 — Google Maps Integration key cached across geocode calls.
 */
const findOne = jest.fn();

jest.mock('../modules/admin/integration.model', () => ({
  Integration: { findOne: (...args: unknown[]) => findOne(...args) },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('node-fetch', () => jest.fn());

import { __resetGoogleMapsKeyCacheForTests, geocodeAddress } from './geocoding.service';

describe('getGoogleMapsApiKey cache Phase 23', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetGoogleMapsKeyCacheForTests();
    delete process.env.GOOGLE_MAPS_API_KEY;
  });

  it('loads Integration once for repeated geocode attempts', async () => {
    findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ apiKey: 'test-key-not-real' }),
    });
    // No network: geocode returns null without key usage asserting findOne count.
    // Force fetch failure path by mocking fetch to reject after key resolve.
    const fetch = require('node-fetch') as jest.Mock;
    fetch.mockRejectedValue(new Error('network'));

    await geocodeAddress('Adyar Chennai');
    await geocodeAddress('Adyar Chennai');
    expect(findOne).toHaveBeenCalledTimes(1);
  });
});
