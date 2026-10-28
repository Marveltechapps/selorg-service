import { customerTrackingEvent } from './order-status-events';
import { orderRealtime } from '../../realtime/orderRealtime';

export type AdminStatusRealtimeDeps = {
  notifyCustomer: typeof orderRealtime.notifyCustomer;
  notifyHhdHub: typeof orderRealtime.notifyHhdHub;
  notifyRiders: typeof orderRealtime.notifyRiders;
  notifyAdminInbox: (payload: unknown) => void;
};

const defaultDeps = (): AdminStatusRealtimeDeps => ({
  notifyCustomer: (...args) => orderRealtime.notifyCustomer(...args),
  notifyHhdHub: (...args) => orderRealtime.notifyHhdHub(...args),
  notifyRiders: (...args) => orderRealtime.notifyRiders(...args),
  notifyAdminInbox: () => undefined,
});

/**
 * Admin dashboard status updates must reach the customer socket only.
 * Do not go through eventBus — ORDER_CONFIRMED also fans out to HHD hubs.
 */
export function emitAdminStatusToCustomer(
  order: { _id: unknown; orderNumber?: string; userId: unknown },
  newStatus: string,
  deps: AdminStatusRealtimeDeps = defaultDeps(),
): void {
  const trackingEvent = customerTrackingEvent(newStatus);
  if (!trackingEvent) return;
  deps.notifyCustomer(String(order.userId), trackingEvent, {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    userId: String(order.userId),
    status: newStatus,
  });
}
