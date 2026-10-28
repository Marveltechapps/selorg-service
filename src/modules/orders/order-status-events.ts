import { EVENT_TYPES } from '../../events/eventTypes';

/**
 * Admin status changes must publish the same bus events the customer socket
 * already bridges. Cancel is emitted by the cancellation path, so it is omitted
 * here to avoid a second `order.cancelled`.
 */
export function customerTrackingEvent(status: string): string | null {
  switch (status) {
    case 'confirmed':
      return EVENT_TYPES.ORDER_CONFIRMED;
    case 'getting-packed':
      return EVENT_TYPES.ORDER_PICKING_STARTED;
    case 'on-the-way':
      return EVENT_TYPES.ORDER_OUT_FOR_DELIVERY;
    case 'arrived':
      return EVENT_TYPES.ORDER_ARRIVED;
    case 'delivered':
      return EVENT_TYPES.ORDER_DELIVERED;
    default:
      return null;
  }
}
