/**
 * Darkstore (HSD) → customer order bridge.
 *
 * The HSD device works on its own `HHDOrder` documents, keyed by the customer
 * order's `orderNumber`, with their own status vocabulary. Updating one did not
 * touch the customer `Order` at all, so a picker could scan, pick, pack and rack
 * an order while the rider's app and the customer's app both still showed
 * "confirmed".
 *
 * This maps each HSD status onto a rider/customer-facing `preparationStage`,
 * writes it to the customer order, and re-emits through the event bus with the
 * `hubKey` and `pickerId` the realtime bridge needs to fan out. The HSD
 * controller emitted neither, which is why those events reached nobody.
 */
import { Order } from '../modules/orders/order.model';
import { HHDOrder } from '../modules/hhd/hhd.models';
import { ORDER_STATUS } from '../modules/hhd/hhd.constants';
import { eventBus } from '../events/eventBus';
import { EVENT_TYPES } from '../events/eventTypes';
import { emitOrderStatus } from './realtime.service';
import { logger } from '../utils/logger';

/** Rider/customer-facing preparation progress, in order. */
export const PREPARATION_STAGES = [
  'awaiting_picker',
  'picking',
  'packed',
  'ready_for_pickup',
  'handed_over',
] as const;
export type PreparationStage = (typeof PREPARATION_STAGES)[number];

/**
 * HSD status → what the rider and customer should see.
 *
 * `customerStatus` is only set where the move is genuinely customer-visible;
 * the rest advance `preparationStage` alone, so the customer's status machine
 * (`VALID_TRANSITIONS`) is never driven into an illegal transition.
 */
const STAGE_MAP: Record<string, { stage: PreparationStage; customerStatus?: string }> = {
  [ORDER_STATUS.PENDING]: { stage: 'awaiting_picker' },
  [ORDER_STATUS.RECEIVED]: { stage: 'awaiting_picker' },
  [ORDER_STATUS.BAG_SCANNED]: { stage: 'picking', customerStatus: 'getting-packed' },
  [ORDER_STATUS.PICKING]: { stage: 'picking', customerStatus: 'getting-packed' },
  [ORDER_STATUS.COMPLETED]: { stage: 'packed' },
  [ORDER_STATUS.PHOTO_VERIFIED]: { stage: 'packed' },
  [ORDER_STATUS.RACK_ASSIGNED]: { stage: 'ready_for_pickup' },
  [ORDER_STATUS.HANDED_OFF]: { stage: 'handed_over' },
};

function rank(stage: PreparationStage): number {
  return PREPARATION_STAGES.indexOf(stage);
}

export interface HsdSyncResult {
  synced: boolean;
  stage?: PreparationStage;
  orderId?: string;
  reason?: string;
}

/**
 * Mirrors one HSD status change onto the customer order and notifies everyone.
 *
 * Never throws — a reporting failure must not roll back the picker's scan,
 * which has already happened physically in the store.
 */
export async function syncHsdStatusToOrder(
  hhdOrderId: string,
  hsdStatus: string,
): Promise<HsdSyncResult> {
  try {
    const mapping = STAGE_MAP[hsdStatus];
    if (!mapping) return { synced: false, reason: `unmapped HSD status '${hsdStatus}'` };

    const hhd = (await HHDOrder.findOne({ orderId: hhdOrderId })
      .select('orderId hubKey')
      .lean()) as { orderId?: string; hubKey?: string } | null;

    // `HHDOrder.orderId` is the customer order's `orderNumber` (see
    // fulfillment.service), with the raw _id as a legacy fallback.
    const order = (await Order.findOne({
      $or: [{ orderNumber: hhdOrderId }, ...(hhdOrderId.match(/^[0-9a-f]{24}$/i) ? [{ _id: hhdOrderId }] : [])],
    })
      .select('_id orderNumber status pickerId offerHubKey preparationStage')
      .lean()) as any;

    if (!order) {
      return { synced: false, reason: `no customer order for '${hhdOrderId}'` };
    }

    // Never walk the stage backwards: a re-scan or a replayed request must not
    // turn "ready_for_pickup" back into "picking".
    const current = order.preparationStage as PreparationStage | undefined;
    if (current && rank(current) >= rank(mapping.stage)) {
      return { synced: false, stage: current, orderId: String(order._id), reason: 'stage already at or past target' };
    }

    const set: Record<string, unknown> = { preparationStage: mapping.stage };
    if (mapping.customerStatus && order.status === 'confirmed') {
      set.status = mapping.customerStatus;
    }

    await Order.updateOne(
      { _id: order._id },
      {
        $set: set,
        $push: {
          timeline: {
            status: `darkstore_${mapping.stage}`,
            timestamp: new Date(),
            actor: 'darkstore',
            note: `Darkstore marked ${mapping.stage.replace(/_/g, ' ')}`,
          },
        },
      },
    );

    const hubKey = String(order.offerHubKey || hhd?.hubKey || '');
    const orderId = String(order._id);

    // Rider + customer sockets. The event bus bridge needs hubKey/pickerId to
    // route; emitOrderStatus covers anyone watching the order room.
    eventBus.emit(EVENT_TYPES.ORDER_PICKED, {
      orderId,
      orderNumber: order.orderNumber,
      hubKey,
      offerHubKey: hubKey,
      pickerId: order.pickerId ? String(order.pickerId) : undefined,
      preparationStage: mapping.stage,
      hsdStatus,
    });
    emitOrderStatus(orderId, {
      status: set.status ?? order.status,
      preparationStage: mapping.stage,
      orderNumber: order.orderNumber,
    });

    logger.info('[hsd-sync] stage advanced', {
      orderId,
      orderNumber: order.orderNumber,
      hsdStatus,
      stage: mapping.stage,
      hubKey: hubKey || null,
      notifiedRider: Boolean(order.pickerId),
    });

    return { synced: true, stage: mapping.stage, orderId };
  } catch (err) {
    logger.error('[hsd-sync] failed', { hhdOrderId, hsdStatus, error: (err as Error).message });
    return { synced: false, reason: (err as Error).message };
  }
}
