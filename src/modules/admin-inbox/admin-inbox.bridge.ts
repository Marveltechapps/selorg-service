import { eventBus } from '../../events/eventBus';
import { isAppReviewEventPayload } from '../app-review/app-review.identity';
import { EVENT_TYPES } from '../../events/eventTypes';
import { logger } from '../../utils/logger';
import { safeNotify } from './admin-inbox.service';
import type { OpsEventInput } from './admin-inbox.types';

const BUS_EVENT: Record<string, string> = {
  [EVENT_TYPES.ORDER_CREATED]: 'ORDER_CREATED',
  [EVENT_TYPES.ORDER_CONFIRMED]: 'ORDER_CONFIRMED',
  [EVENT_TYPES.ORDER_CANCELLED]: 'ORDER_CANCELLED',
  [EVENT_TYPES.ORDER_PICKING_STARTED]: 'PICKER_STARTED_PICKING',
  [EVENT_TYPES.ORDER_PICKED]: 'PICKING_COMPLETED',
  [EVENT_TYPES.ORDER_HHD_SCANNED]: 'BAG_CODE_SCANNED',
  [EVENT_TYPES.ORDER_HANDED_OVER]: 'ORDER_READY_FOR_RIDER',
  [EVENT_TYPES.ORDER_RIDER_ACCEPTED]: 'RIDER_ACCEPTED_ORDER',
  [EVENT_TYPES.ORDER_OUT_FOR_DELIVERY]: 'RIDER_OUT_FOR_DELIVERY',
  [EVENT_TYPES.ORDER_DISPATCHED]: 'RIDER_STARTED_DELIVERY',
  [EVENT_TYPES.ORDER_DELIVERED]: 'ORDER_DELIVERED',
  [EVENT_TYPES.DELIVERY_ASSIGNED]: 'RIDER_ASSIGNED',
  [EVENT_TYPES.DELIVERY_COMPLETED]: 'ORDER_COMPLETED',
  [EVENT_TYPES.PAYMENT_SUCCEEDED]: 'PAYMENT_SUCCESS',
  [EVENT_TYPES.PAYMENT_FAILED]: 'PAYMENT_FAILED',
  [EVENT_TYPES.INVENTORY_LOW_STOCK]: 'LOW_STOCK',
};

let started = false;

function fromBus(eventType: string, payload: Record<string, unknown>): OpsEventInput {
  const orderId = payload.orderId ? String(payload.orderId) : undefined;
  const sku = payload.sku ? String(payload.sku) : '';
  const bag = payload.bagCode ? String(payload.bagCode) : '';
  const entityId = bag || sku || orderId || String(payload.entityId || '');
  return {
    eventType,
    sourceService: 'event-bus',
    entityId,
    orderId,
    orderNumber: payload.orderNumber ? String(payload.orderNumber) : undefined,
    storeId: String(payload.storeId || payload.hubKey || payload.offerHubKey || ''),
    warehouseId: payload.warehouseId ? String(payload.warehouseId) : undefined,
    zoneId: payload.zoneId ? String(payload.zoneId) : undefined,
    customerName: payload.customerName ? String(payload.customerName) : undefined,
    pickerName: payload.pickerName ? String(payload.pickerName) : undefined,
    riderName: payload.riderName ? String(payload.riderName) : undefined,
    amount: typeof payload.amount === 'number' ? payload.amount : typeof payload.totalBill === 'number' ? payload.totalBill : undefined,
    status: payload.status ? String(payload.status) : undefined,
    metadata: {
      hubKey: payload.hubKey || payload.offerHubKey || undefined,
      pickerId: payload.pickerId || undefined,
      sku: sku || undefined,
      bagCode: bag || undefined,
      rackCode: payload.rackCode || undefined,
    },
  };
}

/** Subscribe once. Order, payment, and inventory events already published on the platform bus land here. */
export function startAdminInboxBridge(): void {
  if (started) return;
  started = true;
  for (const [busEvent, eventType] of Object.entries(BUS_EVENT)) {
    eventBus.on(busEvent, (payload: Record<string, unknown> = {}) => {
      try {
        if (isAppReviewEventPayload(payload)) return;
        safeNotify(fromBus(eventType, payload));
      } catch (err) {
        logger.warn('[admin-inbox] bridge failed', { busEvent, error: (err as Error).message });
      }
    });
  }
  eventBus.on(EVENT_TYPES.INVENTORY_UPDATED, (payload: Record<string, unknown> = {}) => {
    const reason = String(payload.reason || '');
    if (reason === 'substituted') {
      safeNotify(fromBus('PRODUCT_SUBSTITUTION_REQUIRED', payload));
      return;
    }
    const quantity = typeof payload.quantity === 'number' ? payload.quantity : null;
    const threshold = typeof payload.threshold === 'number' ? payload.threshold : null;
    if (quantity === null || threshold === null) return;
    if (quantity <= 0) safeNotify(fromBus('OUT_OF_STOCK', payload));
    else if (quantity <= threshold) safeNotify(fromBus('LOW_STOCK', payload));
  });
}
