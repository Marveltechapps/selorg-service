import { AppError } from '../../utils/AppError';
import { HHDItem, IHHDOrder } from './hhd.models';
import { ITEM_STATUS } from './hhd.constants';

const RESOLVED_ITEM_STATUSES = new Set<string>([
  ITEM_STATUS.SCANNED,
  ITEM_STATUS.NOT_FOUND,
  ITEM_STATUS.SUBSTITUTED,
  ITEM_STATUS.COMPLETED,
]);

const BAG_SIZE_RANK: Record<string, number> = { XS: 1, S: 2, M: 3, L: 4, XL: 5 };

const BAG_SIZE_WORDS: Array<[RegExp, string]> = [
  [/extra\s*small/i, 'XS'],
  [/extra\s*large/i, 'XL'],
  [/small/i, 'S'],
  [/medium/i, 'M'],
  [/large/i, 'L'],
];

/** Accepts a size code (`M`) or a label (`25L Medium`). */
function bagSizeRank(raw?: string | null): number | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  const code = value.toUpperCase();
  if (BAG_SIZE_RANK[code]) return BAG_SIZE_RANK[code];
  for (const [pattern, size] of BAG_SIZE_WORDS) {
    if (pattern.test(value)) return BAG_SIZE_RANK[size];
  }
  return null;
}

function normalizeRackCode(raw?: string | null): string {
  const value = String(raw || '').trim();
  const m = value.match(/^Rack-([A-Z0-9]+)-Slot(\d+)$/i);
  if (m) return `RACK-${m[1].toUpperCase()}-SLOT${parseInt(m[2], 10)}`;
  return value.toUpperCase();
}

function normalizeName(raw?: string | null): string {
  return String(raw || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Bag QR must belong to this order: once a bag is linked no other bag is accepted,
 * and a physical BAG-* QR must be at least the recommended size.
 */
export function assertBagFitsOrder(
  parsed: { bagId: string; litres: number; size: string; sizeLabel: string },
  order: Pick<IHHDOrder, 'orderId' | 'bagId' | 'recommendedBagSize'>,
): void {
  if (order.bagId && order.bagId !== parsed.bagId) {
    throw new AppError(
      `Order ${order.orderId} is already linked to bag ${order.bagId}. Scan that bag.`,
      409,
      'BAG_MISMATCH',
    );
  }

  // Order-package fallback (order number / customer bag code) carries no size.
  if (parsed.litres <= 0) return;

  const required = bagSizeRank(order.recommendedBagSize);
  if (required == null) return;
  const scanned = bagSizeRank(parsed.size);
  if (scanned == null || scanned < required) {
    throw new AppError(
      `Bag ${parsed.bagId} (${parsed.sizeLabel}) is too small. This order needs a ${order.recommendedBagSize} bag.`,
      409,
      'BAG_SIZE_MISMATCH',
    );
  }
}

/** Later steps (photo) must reference the bag the bag scan linked to this order. */
export function assertBagMatchesOrder(
  bagId: string | null | undefined,
  order: Pick<IHHDOrder, 'orderId' | 'bagId'>,
): void {
  if (!order.bagId) {
    throw new AppError(`Scan a bag for order ${order.orderId} first`, 409, 'BAG_NOT_SCANNED');
  }
  if (String(bagId || '').trim() !== order.bagId) {
    throw new AppError(
      `Bag ${bagId || '(none)'} is not linked to order ${order.orderId}. Expected ${order.bagId}.`,
      409,
      'BAG_MISMATCH',
    );
  }
}

/**
 * Rack QR must match the rack / rider the order is routed to, when one is set.
 * With no target the scanned rack becomes the assignment.
 */
export function assertRackMatchesOrder(
  scanned: { rackCode: string; riderName: string },
  order: Pick<IHHDOrder, 'targetRackCode' | 'targetRiderName'>,
  dispatchBay?: string | null,
): void {
  const expectedRack = order.targetRackCode || dispatchBay || '';
  if (expectedRack && normalizeRackCode(expectedRack) !== normalizeRackCode(scanned.rackCode)) {
    throw new AppError(
      `Wrong rack. This order goes to ${expectedRack}, not ${scanned.rackCode}.`,
      409,
      'WRONG_RACK',
    );
  }

  const expectedRider = order.targetRiderName || '';
  if (expectedRider && normalizeName(expectedRider) !== normalizeName(scanned.riderName)) {
    throw new AppError(
      `Wrong rider. This order is for ${expectedRider}, not ${scanned.riderName}.`,
      409,
      'WRONG_RIDER',
    );
  }
}

export async function assertAllItemsResolved(orderId: string): Promise<void> {
  const items = await HHDItem.find({ orderId }).select('status').lean();
  const unresolved = items.filter((it) => !RESOLVED_ITEM_STATUSES.has(String(it.status)));
  if (unresolved.length > 0) {
    throw new AppError(
      `${unresolved.length} item(s) in order ${orderId} are not scanned yet`,
      409,
      'ITEMS_NOT_SCANNED',
    );
  }
}
