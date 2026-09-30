import { HHDOrder, HHDUser, IHHDOrder } from './hhd.models';
import { ORDER_STATUS } from './hhd.constants';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { Order } from '../orders/order.model';

export function effectiveHubKey(raw?: string | null): string {
  const v = String(raw || '').trim();
  return v || DEFAULT_HUB_KEY;
}

export function hubsMatch(a?: string | null, b?: string | null): boolean {
  return effectiveHubKey(a).toLowerCase() === effectiveHubKey(b).toLowerCase();
}

export async function resolveOperatorHub(userId: string): Promise<string> {
  const user = await HHDUser.findById(userId).select('warehouse darkstore').lean();
  return effectiveHubKey((user?.warehouse || user?.darkstore || null) as string | null);
}

function unassignedPendingFilter(hubKey: string): Record<string, unknown> {
  const hubClause: Record<string, unknown>[] = [{ hubKey }];
  if (hubKey === DEFAULT_HUB_KEY) {
    hubClause.push({ hubKey: null }, { hubKey: { $exists: false } }, { hubKey: '' });
  }
  return {
    status: ORDER_STATUS.PENDING,
    $and: [
      { $or: [{ userId: null }, { userId: { $exists: false } }] },
      { $or: hubClause },
    ],
  };
}

function hubEligible(orderHub: string | null | undefined, operatorHub: string): boolean {
  if (!orderHub) {
    return operatorHub === DEFAULT_HUB_KEY || hubsMatch(orderHub, operatorHub);
  }
  return hubsMatch(orderHub, operatorHub);
}

export async function listAvailableHhdOrders(userId: string, limit = 50): Promise<IHHDOrder[]> {
  const operatorHub = await resolveOperatorHub(userId);
  const rows = await HHDOrder.find(unassignedPendingFilter(operatorHub))
    .sort({ createdAt: 1 })
    .limit(Math.min(100, Math.max(1, limit)));

  const numbers = rows.map((r) => r.orderId);
  if (!numbers.length) return [];

  const blocked = await Order.find({
    orderNumber: { $in: numbers },
    status: { $in: ['cancelled'] },
  })
    .select('orderNumber')
    .lean();
  const blockedSet = new Set(blocked.map((o) => String(o.orderNumber)));

  return rows.filter((row) => {
    if (blockedSet.has(row.orderId)) return false;
    return hubEligible(row.hubKey, operatorHub);
  });
}

/**
 * Accept/Start an order. Assigned orders are accepted by their holder; a pool
 * order is first assigned through the same cap- and shift-checked path the
 * auto-assigner uses.
 */
export async function claimHhdOrder(userId: string, orderId: string): Promise<IHHDOrder> {
  const { acceptAssignment } = await import('./hhd.assignment.service');
  return acceptAssignment(orderId, userId);
}
