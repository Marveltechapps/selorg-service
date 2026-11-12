/**
 * A rider has 2 hours from the acceptance timestamp to finish the delivery.
 * The window is fixed: it is not read from the environment, so a deploy cannot
 * silently lengthen it. Callers pass `now` so tests can hit the exact boundary.
 */
export const RIDER_DELIVERY_WINDOW_MS = 2 * 60 * 60 * 1000;

const ACTIVE_HOLD_STAGES = ['accepted', 'at_store', 'picked_up'] as const;

export function deliveryWindowCutoff(now: Date): Date {
  return new Date(now.getTime() - RIDER_DELIVERY_WINDOW_MS);
}

export function deliveryDeadlineFromAcceptance(acceptedAt: Date): Date {
  return new Date(acceptedAt.getTime() + RIDER_DELIVERY_WINDOW_MS);
}

function asDate(value: unknown): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface DeliveryWindowOrder {
  deliveryType?: string | null;
  riderStage?: string | null;
  status?: string | null;
  acceptedAt?: Date | string | null;
  assignedAt?: Date | string | null;
  createdAt?: Date | string | null;
  deliveryDeadlineAt?: Date | string | null;
}

/**
 * Clock that the 2-hour window starts from.
 * `acceptedAt` is the rider's accept tap. `assignedAt` covers an admin assign
 * that wrote the same instant. `createdAt` is only a fallback for legacy rows
 * that are already in a hold stage and have neither stamp — a brand-new offer
 * is not a hold, so this cannot cancel an order the moment it is placed.
 */
export function holdAcceptanceAt(order: DeliveryWindowOrder): Date | null {
  return asDate(order.acceptedAt) || asDate(order.assignedAt) || asDate(order.createdAt);
}

export function resolveDeliveryDeadline(order: DeliveryWindowOrder): Date | null {
  const stored = asDate(order.deliveryDeadlineAt);
  if (stored) return stored;
  const accepted = asDate(order.acceptedAt) || asDate(order.assignedAt);
  if (accepted) return deliveryDeadlineFromAcceptance(accepted);
  const created = asDate(order.createdAt);
  if (created && ACTIVE_HOLD_STAGES.includes(String(order.riderStage || '') as (typeof ACTIVE_HOLD_STAGES)[number])) {
    return deliveryDeadlineFromAcceptance(created);
  }
  return null;
}

/** True when this hold should be cancelled. Delivered, cancelled, offered, and bulk orders are never expired here. */
export function isDeliveryWindowExpired(order: DeliveryWindowOrder, now: Date): boolean {
  if (order.deliveryType === 'bulk') return false;
  if (!ACTIVE_HOLD_STAGES.includes(String(order.riderStage || '') as (typeof ACTIVE_HOLD_STAGES)[number])) return false;
  if (order.status === 'delivered' || order.status === 'cancelled') return false;
  const deadline = resolveDeliveryDeadline(order);
  if (!deadline) return false;
  return deadline.getTime() <= now.getTime();
}

/**
 * Mongo filter for holds whose delivery window has elapsed.
 * Mirrors `isDeliveryWindowExpired`: deadline instant wins, otherwise
 * acceptedAt, then assignedAt, then createdAt.
 */
export function overdueAcceptedOrderFilter(now: Date): Record<string, unknown> {
  const cutoff = deliveryWindowCutoff(now);
  const noDeadline = { $or: [{ deliveryDeadlineAt: null }, { deliveryDeadlineAt: { $exists: false } }] };
  const noAccepted = { $or: [{ acceptedAt: null }, { acceptedAt: { $exists: false } }] };
  const noAssigned = { $or: [{ assignedAt: null }, { assignedAt: { $exists: false } }] };
  return {
    deliveryType: { $ne: 'bulk' },
    riderStage: { $in: [...ACTIVE_HOLD_STAGES] },
    status: { $nin: ['delivered', 'cancelled'] },
    $or: [
      { deliveryDeadlineAt: { $ne: null, $lte: now } },
      { $and: [noDeadline, { acceptedAt: { $ne: null, $lte: cutoff } }] },
      { $and: [noDeadline, noAccepted, { assignedAt: { $ne: null, $lte: cutoff } }] },
      { $and: [noDeadline, noAccepted, noAssigned, { createdAt: { $lte: cutoff } }] },
    ],
  };
}

/**
 * Extra clause for the rider's "my orders" query so a delivered, cancelled,
 * or past-deadline hold is never returned as an active order — even in the
 * moment before the expiry write commits.
 */
export function visibleActiveHoldClause(now: Date): Record<string, unknown> {
  const cutoff = deliveryWindowCutoff(now);
  const noDeadline = { $or: [{ deliveryDeadlineAt: null }, { deliveryDeadlineAt: { $exists: false } }] };
  const noAccepted = { $or: [{ acceptedAt: null }, { acceptedAt: { $exists: false } }] };
  const noAssigned = { $or: [{ assignedAt: null }, { assignedAt: { $exists: false } }] };
  return {
    status: { $nin: ['delivered', 'cancelled'] },
    $or: [
      { riderStage: 'offered' },
      { riderStage: { $in: [...ACTIVE_HOLD_STAGES] }, deliveryDeadlineAt: { $gt: now } },
      { riderStage: { $in: [...ACTIVE_HOLD_STAGES] }, ...noDeadline, acceptedAt: { $gt: cutoff } },
      {
        riderStage: { $in: [...ACTIVE_HOLD_STAGES] },
        ...noDeadline,
        $and: [noAccepted, { assignedAt: { $gt: cutoff } }],
      },
      {
        riderStage: { $in: [...ACTIVE_HOLD_STAGES] },
        ...noDeadline,
        $and: [noAccepted, noAssigned, { createdAt: { $gt: cutoff } }],
      },
    ],
  };
}
