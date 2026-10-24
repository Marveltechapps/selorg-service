import { ITEM_STATUS, ORDER_STATUS, OrderStatus } from './hhd.constants';
import { AppError } from '../../utils/AppError';
import { HHDItem, HHDPhoto } from './hhd.models';

/**
 * Device flow:
 * accept → start picking (location + barcode) → container → handover.
 * Bag-before-pick remains valid so an in-progress order can finish.
 */
const TRANSITIONS: Record<string, OrderStatus[]> = {
  [ORDER_STATUS.PENDING]: [ORDER_STATUS.RECEIVED],
  [ORDER_STATUS.RECEIVED]: [
    ORDER_STATUS.PICKING,
    ORDER_STATUS.BAG_SCANNED,
    ORDER_STATUS.PENDING,
  ],
  [ORDER_STATUS.BAG_SCANNED]: [ORDER_STATUS.PICKING],
  [ORDER_STATUS.PICKING]: [
    ORDER_STATUS.COMPLETED,
    ORDER_STATUS.PHOTO_VERIFIED,
  ],
  [ORDER_STATUS.PHOTO_VERIFIED]: [ORDER_STATUS.RACK_ASSIGNED, ORDER_STATUS.COMPLETED],
  [ORDER_STATUS.RACK_ASSIGNED]: [ORDER_STATUS.HANDED_OFF, ORDER_STATUS.COMPLETED],
  [ORDER_STATUS.COMPLETED]: [],
  [ORDER_STATUS.HANDED_OFF]: [],
};

export function assertOrderTransition(from: string, to: string): void {
  if (!Object.values(ORDER_STATUS).includes(to as OrderStatus)) {
    throw new AppError(`Invalid status '${to}'`, 400, 'VALIDATION_ERROR');
  }
  const allowed = TRANSITIONS[from] ?? [];
  if (!allowed.includes(to as OrderStatus)) {
    throw new AppError(
      `Cannot transition order from '${from}' to '${to}'`,
      409,
      'INVALID_TRANSITION',
    );
  }
}

export function isValidOrderStatus(status: string): status is OrderStatus {
  return Object.values(ORDER_STATUS).includes(status as OrderStatus);
}

const RESOLVED_ITEM_STATUSES = new Set<string>([
  ITEM_STATUS.SCANNED,
  ITEM_STATUS.NOT_FOUND,
  ITEM_STATUS.SUBSTITUTED,
  ITEM_STATUS.COMPLETED,
]);

/** Same gate the confirm-pick path uses: every line is scanned or explicitly resolved. */
export async function assertOrderLinesResolved(orderId: string): Promise<void> {
  const items = await HHDItem.find({ orderId }).select('status').lean();
  const unresolved = items.filter((it) => !RESOLVED_ITEM_STATUSES.has(String(it.status)));
  if (unresolved.length > 0) {
    throw new AppError(
      'Cannot complete pick until all items are resolved',
      409,
      'INVALID_TRANSITION',
    );
  }
}

/**
 * Orders are not bag-scanned. A proof photo is stored on the bag when the order
 * already has one, otherwise on the ticket itself.
 */
export function resolvePhotoBagId(
  requested: string | null | undefined,
  orderBagId: string | null | undefined,
  ticketId: string,
): string {
  const fromClient = String(requested || '').trim();
  if (fromClient) return fromClient;
  const fromOrder = String(orderBagId || '').trim();
  if (fromOrder) return fromOrder;
  return ticketId;
}

/** Handover needs a proof photo whose bytes were accepted. The picker cannot self-certify a missing one. */
export async function assertVerifiedHandoverPhoto(orderId: string, bagId?: string | null): Promise<void> {
  const filter: Record<string, unknown> = { orderId, verified: true };
  const bag = String(bagId ?? '').trim();
  if (bag) filter.bagId = bag;
  const photo = await HHDPhoto.findOne(filter).select('_id').lean();
  if (!photo) {
    throw new AppError(
      'A verified proof photo is required before handover',
      409,
      'PHOTO_NOT_VERIFIED',
    );
  }
}
