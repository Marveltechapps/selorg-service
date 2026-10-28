import { EVENT_TYPES } from '../../events/eventTypes';
import { customerTrackingEvent } from './order-status-events';

describe('customerTrackingEvent', () => {
  it('maps each admin status the customer app listens for', () => {
    expect(customerTrackingEvent('confirmed')).toBe(EVENT_TYPES.ORDER_CONFIRMED);
    expect(customerTrackingEvent('getting-packed')).toBe(EVENT_TYPES.ORDER_PICKING_STARTED);
    expect(customerTrackingEvent('on-the-way')).toBe(EVENT_TYPES.ORDER_OUT_FOR_DELIVERY);
    expect(customerTrackingEvent('arrived')).toBe(EVENT_TYPES.ORDER_ARRIVED);
    expect(customerTrackingEvent('delivered')).toBe(EVENT_TYPES.ORDER_DELIVERED);
  });

  it('does not emit a second cancel event', () => {
    expect(customerTrackingEvent('cancelled')).toBeNull();
    expect(customerTrackingEvent('pending')).toBeNull();
  });
});
