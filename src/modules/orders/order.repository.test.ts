import { orderFilter } from './order.repository';

describe('orderFilter', () => {
  it('treats a 24-hex id as _id', () => {
    expect(orderFilter('6ac4cd4222c056adb3c403cc')).toEqual({ _id: '6ac4cd4222c056adb3c403cc' });
  });

  it('treats a 12-character order number as orderNumber, not _id', () => {
    expect(orderFilter('ADM-MUWJ5XDQ')).toEqual({ orderNumber: 'ADM-MUWJ5XDQ' });
  });

  it('treats customer order numbers as orderNumber', () => {
    expect(orderFilter('ORD-20261006-00198')).toEqual({ orderNumber: 'ORD-20261006-00198' });
  });
});
