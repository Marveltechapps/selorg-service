import { customerEmitRooms } from './customer-emit-rooms';

describe('customerEmitRooms', () => {
  it('lists the customer room and the order room together so one emit reaches both', () => {
    expect(customerEmitRooms('user-1', 'order-9')).toEqual(['customer:user-1', 'order:order-9']);
  });

  it('omits the order room when there is no order id', () => {
    expect(customerEmitRooms('user-1', null)).toEqual(['customer:user-1']);
  });
});
