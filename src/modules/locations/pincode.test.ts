import { parseIndiaPostPincode } from './locations.service';

describe('parseIndiaPostPincode', () => {
  it('reads city and state from a postal payload and ignores an unknown PIN', () => {
    expect(parseIndiaPostPincode([
      {
        Status: 'Success',
        PostOffice: [
          { Name: 'Adyar', District: 'Chennai', State: 'Tamil Nadu', DeliveryStatus: 'Delivery' },
        ],
      },
    ])).toEqual({ city: 'Chennai', state: 'Tamil Nadu', area: 'Adyar' });

    expect(parseIndiaPostPincode([{ Status: 'Error', PostOffice: null }])).toBeNull();
    expect(parseIndiaPostPincode([])).toBeNull();
  });
});
