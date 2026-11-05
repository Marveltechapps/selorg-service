import { decodeGooglePolyline } from './geocoding.service';

describe('decodeGooglePolyline', () => {
  it('decodes the Google sample polyline', () => {
    const points = decodeGooglePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(points).toEqual([
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
      { lat: 43.252, lng: -126.453 },
    ]);
  });
});
