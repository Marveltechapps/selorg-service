/**
 * Order-assignment notification for the rider app.
 *
 * Every assignment must go out on BOTH channels, because they cover different
 * app states and neither is sufficient alone:
 *
 *   Socket.IO  — instant, but only while the JS context is alive (app in the
 *                foreground, or backgrounded with the duty foreground service
 *                running).
 *   FCM push   — the only channel that reaches a device in Doze or an app that
 *                has been killed. Sent data-only at priority "high" so the
 *                app's background handler can raise the full-screen alert
 *                itself, with its own countdown and Accept/Reject actions.
 *
 * Push tokens are stored per device in `picker_push_tokens` (keyed by the
 * PickerUser id, which is also the rider's socket room), with a legacy single
 * token on PickerUser.pushToken for older app builds.
 */
import { PickerPushToken } from '../modules/picker/picker.rider.models';
import { PickerUser } from '../modules/picker/picker.models';
import { Rider, RiderHR } from '../modules/rider/rider.models';
import { emitOrderAssigned, emitToHubRiders, emitOrderTaken, emitToPicker } from './realtime.service';
import { sendToTokens } from './fcm.service';
import { logger } from '../utils/logger';

export interface AssignmentPayload {
  orderNum?: string;
  pickup?: string;
  deliver?: string;
  payout?: number | string;
  distance?: string;
  /** Rider → pickup hub, shown as the first leg on the offer card. */
  pickupDistance?: string;
  time?: string;
  items?: number;
}

/** FCM data values must all be strings; undefined/null keys are dropped. */
function toDataStrings(input: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null || value === '') continue;
    out[key] = String(value);
  }
  return out;
}

async function getRiderTokens(riderId: string): Promise<string[]> {
  const tokens = new Set<string>();
  try {
    const docs = (await PickerPushToken.find({ pickerId: riderId, isActive: true })
      .select('token')
      .lean()) as Array<{ token?: string }>;
    for (const doc of docs) {
      if (doc.token) tokens.add(doc.token);
    }
  } catch (err) {
    logger.warn('[assign] push token lookup failed', { riderId, error: (err as Error).message });
  }

  if (tokens.size === 0) {
    // Legacy fallback for app builds that registered before picker_push_tokens.
    try {
      const user = (await PickerUser.findById(riderId).select('pushToken').lean()) as
        | { pushToken?: string }
        | null;
      if (user?.pushToken) tokens.add(user.pushToken);
    } catch {
      // Non-fatal — the socket emit has already gone out.
    }
  }

  return [...tokens];
}

/**
 * Notifies a rider that an order has been assigned to them.
 *
 * Never throws: an assignment must not be rolled back because a push failed.
 * Call it after the assignment has been persisted.
 */
export async function notifyRiderAssigned(
  riderId: string,
  orderId: string,
  payload: AssignmentPayload = {},
): Promise<void> {
  if (!riderId || !orderId) return;

  // Socket first — it is in-process and costs nothing.
  try {
    emitOrderAssigned(orderId, riderId, { ...payload });
    void import('../modules/admin-inbox/admin-inbox.service').then(async ({ safeNotify }) => {
      const { Order } = await import('../modules/orders/order.model');
      const order = /^[a-f0-9]{24}$/i.test(orderId)
        ? await Order.findById(orderId).select('offerHubKey storeId orderNumber customerName totalBill').lean()
        : null;
      safeNotify({
        eventType: 'RIDER_ASSIGNED',
        sourceService: 'rider-assignment',
        entityId: orderId,
        orderId,
        orderNumber: order?.orderNumber || payload.orderNum,
        storeId: String(order?.storeId || order?.offerHubKey || ''),
        customerName: order?.customerName,
        amount: order?.totalBill,
        riderName: riderId,
      });
    }).catch(() => undefined);
  } catch (err) {
    logger.warn('[assign] socket emit failed', { riderId, orderId, error: (err as Error).message });
  }

  try {
    const tokens = await getRiderTokens(riderId);
    if (tokens.length === 0) {
      logger.warn('[assign] rider has no push token — background delivery impossible', {
        riderId,
        orderId,
      });
      return;
    }

    const sent = await sendToTokens(tokens, {
      title: `New order ${payload.orderNum ?? ''}`.trim(),
      body: payload.deliver ? `Deliver to ${payload.deliver}` : 'Tap to view the order',
      data: toDataStrings({
        type: 'order:assigned',
        orderId,
        orderNum: payload.orderNum,
        pickup: payload.pickup,
        deliver: payload.deliver,
        payout: payload.payout,
        distance: payload.distance,
        pickupDistance: payload.pickupDistance,
        time: payload.time,
        items: payload.items,
      }),
    });

    logger.info('[assign] rider notified', { riderId, orderId, tokens: tokens.length, sent });
  } catch (err) {
    logger.error('[assign] push failed', { riderId, orderId, error: (err as Error).message });
  }
}

/** Last 10 digits, so "+919876543210" and "9876543210" compare equal. */
function phoneKey(raw: unknown): string {
  return String(raw ?? '').replace(/\D/g, '').slice(-10);
}

/**
 * Resolves a dispatch-board rider (`RIDER-123`) to the PickerUser account the
 * rider app authenticates as.
 *
 * Prefers the stored `pickerUserId` link. Older rider records predate that
 * field, so it falls back to matching the RiderHR record's phone or email and
 * writes the link back — a one-time repair per rider, not a lookup on every
 * assignment.
 */
export async function resolveRiderPickerId(riderCode: string): Promise<string | null> {
  if (!riderCode) return null;

  const rider = (await Rider.findOne({ id: riderCode }).select('pickerUserId').lean()) as
    | { pickerUserId?: unknown }
    | null;
  if (!rider) return null;
  if (rider.pickerUserId) return String(rider.pickerUserId);

  const profile = (await RiderHR.findOne({ id: riderCode })
    .select('phone email')
    .lean()) as { phone?: string; email?: string } | null;
  if (!profile) return null;

  const digits = phoneKey(profile.phone);
  const email = String(profile.email || '').trim().toLowerCase();
  const or: Record<string, unknown>[] = [];
  // Seeded placeholders must never match a real account.
  if (digits && digits !== '0000000000') or.push({ phone: { $regex: `${digits}$` } });
  if (email && !email.endsWith('@example.com')) or.push({ email });
  if (or.length === 0) return null;

  const user = (await PickerUser.findOne({ $or: or }).select('_id').lean()) as
    | { _id?: unknown }
    | null;
  if (!user?._id) return null;

  await Rider.updateOne({ id: riderCode }, { $set: { pickerUserId: user._id } }).catch(() => {});
  logger.info('[assign] linked dispatch rider to app account', {
    riderCode,
    pickerUserId: String(user._id),
  });
  return String(user._id);
}

/**
 * Dispatch-board variant: takes a `RIDER-123` code instead of a PickerUser id.
 * A rider with no linked app account is logged and skipped rather than failing
 * the assignment, which has already been persisted by the caller.
 */
export async function notifyDispatchRiderAssigned(
  riderCode: string,
  orderId: string,
  payload: AssignmentPayload = {},
): Promise<void> {
  try {
    const pickerId = await resolveRiderPickerId(riderCode);
    if (!pickerId) {
      logger.warn('[assign] dispatch rider has no linked app account — not notified', {
        riderCode,
        orderId,
      });
      return;
    }
    await notifyRiderAssigned(pickerId, orderId, payload);
  } catch (err) {
    logger.error('[assign] dispatch notify failed', {
      riderCode,
      orderId,
      error: (err as Error).message,
    });
  }
}

export type OnlineRiderExclusion = {
  riderId: string;
  reason: 'vehicle_mismatch' | 'hub_mismatch' | 'hub_unresolved';
  vehicleMode?: string;
  riderHubRaw?: string | null;
  riderHubResolved?: string | null;
};

/**
 * Online riders whose vehicle matches the order: auto is bulk, bike / scooty / cycle are single.
 * When `hubKey` is set, only riders whose `currentLocationId` resolves to that hub are returned
 * so open offers are not pushed to unrelated dark stores (list API already hub-filters).
 */
export async function listOnlineRiderIds(
  orderKind: 'standard' | 'bulk' = 'standard',
  hubKey?: string | null,
): Promise<string[]> {
  const { deriveDeliveryMode } = await import('../modules/picker/picker.models');
  const rows = (await PickerUser.find({
    isOnline: true,
    onBreak: { $ne: true },
    isAppReviewDemo: { $ne: true },
    $or: [{ workforceRole: 'rider' }, { workforceRole: { $exists: false } }, { workforceRole: null }],
  })
    .select('_id vehicleType deliveryMode currentLocationId')
    .lean()) as Array<{
    _id: unknown;
    vehicleType?: string | null;
    deliveryMode?: string | null;
    currentLocationId?: string | null;
  }>;

  const excluded: OnlineRiderExclusion[] = [];
  let matched = rows.filter((row) => {
    const mode = row.vehicleType
      ? deriveDeliveryMode(row.vehicleType)
      : row.deliveryMode === 'bulk'
        ? 'bulk'
        : 'standard';
    if (mode !== orderKind) {
      excluded.push({
        riderId: String(row._id),
        reason: 'vehicle_mismatch',
        vehicleMode: mode,
      });
      return false;
    }
    return true;
  });

  const hub = String(hubKey || '').trim();
  if (hub) {
    const { resolveWarehouseKey } = await import('../modules/picker/picker.hub');
    // Resolve order hub without inventing the default when the key is orphan —
    // otherwise Adyar riders get offers tagged with an unrelated raw hub string.
    const targetHub =
      (await resolveWarehouseKey(hub, { fallbackToDefault: false })) ||
      (await resolveWarehouseKey(hub, { fallbackToDefault: true })) ||
      hub;
    const hubResolved = await Promise.all(
      matched.map(async (row) => {
        // Do NOT fall back unknown rider hubs to the default dark store — that
        // would push Adyar offers to riders whose location id is orphan/unresolved.
        const riderHub = await resolveWarehouseKey(row.currentLocationId, {
          fallbackToDefault: false,
        });
        const raw = String(row.currentLocationId || '').trim();
        const resolved = riderHub || (raw === targetHub ? raw : null);
        const ok = resolved === targetHub;
        if (!ok) {
          excluded.push({
            riderId: String(row._id),
            reason: resolved ? 'hub_mismatch' : 'hub_unresolved',
            riderHubRaw: raw || null,
            riderHubResolved: resolved,
          });
        }
        return { id: String(row._id), ok };
      }),
    );
    const ids = hubResolved.filter((r) => r.ok).map((r) => r.id);
    logger.info('[offer] eligible online riders at hub', {
      hubKey: targetHub,
      hubRaw: hub,
      orderKind,
      onlineCandidates: rows.length,
      eligible: ids.length,
      excluded: excluded.length,
      exclusionSample: excluded.slice(0, 8),
    });
    return ids;
  }

  const ids = matched.map((row) => String(row._id));
  if (excluded.length) {
    logger.info('[offer] eligible online riders (no hub filter)', {
      orderKind,
      eligible: ids.length,
      excluded: excluded.length,
      exclusionSample: excluded.slice(0, 8),
    });
  }
  return ids;
}

/**
 * When a rider goes online, push currently open hub offers to them immediately
 * so they do not wait for offer TTL expiry + sweeper (handover-with-no-riders case).
 */
export async function pushOpenOffersToRider(riderId: string): Promise<{ offered: number }> {
  if (!riderId) return { offered: 0 };
  try {
    const { Order } = await import('../modules/orders/order.model');
    const { deriveDeliveryMode } = await import('../modules/picker/picker.models');
    const {
      normalizeRiderHubKey,
      hubKeyAliases,
    } = await import('../modules/picker/picker.hub');
    const {
      availableOrdersFilter,
    } = await import('../modules/picker/picker.order.service');

    const user = (await PickerUser.findById(riderId)
      .select('isOnline onBreak vehicleType deliveryMode currentLocationId isAppReviewDemo')
      .lean()) as {
      isOnline?: boolean;
      onBreak?: boolean;
      vehicleType?: string | null;
      deliveryMode?: string | null;
      currentLocationId?: string | null;
      isAppReviewDemo?: boolean;
    } | null;
    if (!user?.isOnline || user.onBreak) return { offered: 0 };
    if (user.isAppReviewDemo) return { offered: 0 };

    const orderKind = user.vehicleType
      ? deriveDeliveryMode(user.vehicleType)
      : user.deliveryMode === 'bulk'
        ? 'bulk'
        : 'standard';
    const hubKey = await normalizeRiderHubKey(riderId, user.currentLocationId);
    const aliases = await hubKeyAliases(hubKey);
    const filter = availableOrdersFilter(hubKey, orderKind, aliases);
    const open = (await Order.find(filter)
      .select('_id orderNumber deliveryAddress deliveryFee etaMinutes items offerHubKey')
      .sort({ offerExpiresAt: 1 })
      .limit(20)
      .lean()) as Array<{
      _id: unknown;
      orderNumber?: string;
      deliveryAddress?: { line1?: string; line2?: string; city?: string };
      deliveryFee?: number;
      etaMinutes?: number;
      items?: unknown[];
      offerHubKey?: string | null;
    }>;

    if (!open.length) {
      logger.info('[offer] go-online — no open offers at hub', { riderId, hubKey, orderKind });
      return { offered: 0 };
    }

    for (const order of open) {
      const addr = order.deliveryAddress;
      const deliverLabel =
        [addr?.line1, addr?.line2, addr?.city].filter(Boolean).join(', ') || '';
      // Open-offer path (not exclusive assign) — same channels as handover broadcast.
      await broadcastOfferToHub(hubKey, [riderId], String(order._id), {
        orderNum: order.orderNumber,
        pickup: order.offerHubKey || hubKey,
        deliver: deliverLabel,
        payout: order.deliveryFee ?? 0,
        distance: '',
        time: String(order.etaMinutes ?? 30),
        items: Array.isArray(order.items) ? order.items.length : 0,
      });
    }

    logger.info('[offer] go-online pushed open offers to rider', {
      riderId,
      hubKey,
      orderKind,
      offered: open.length,
    });
    return { offered: open.length };
  } catch (err) {
    logger.warn('[offer] go-online open-offer push failed', {
      riderId,
      error: (err as Error).message,
    });
    return { offered: 0 };
  }
}

/**
 * Broadcasts one offer to every online rider.
 *
 * This is the open-offer model: no rider is pre-assigned, all of them are shown
 * the same order, and `acceptOrder`'s conditional claim decides the winner. A
 * single multicast carries every device token, so 20 riders cost one FCM call,
 * not 20. Each rider also gets the event on their personal socket room, because
 * hub-room membership often does not match the order's hub key.
 */
export async function broadcastOfferToHub(
  hubKey: string,
  riderIds: string[],
  orderId: string,
  payload: AssignmentPayload = {},
): Promise<{ riders: number; pushed: number }> {
  if (!orderId || riderIds.length === 0) return { riders: 0, pushed: 0 };

  // Socket first: instant for anyone with the app awake.
  try {
    for (const riderId of riderIds) {
      emitOrderAssigned(orderId, riderId, payload);
    }
    emitToHubRiders(hubKey, 'order:assigned', { orderId, ...payload });
  } catch (err) {
    logger.warn('[offer] hub socket emit failed', { hubKey, orderId, error: (err as Error).message });
  }

  let pushed = 0;
  try {
    const tokenLists = await Promise.all(riderIds.map((id) => getRiderTokens(id)));
    const tokens = [...new Set(tokenLists.flat())];
    if (tokens.length === 0) {
      logger.warn('[offer] no push tokens for any online rider at hub', { hubKey, orderId, riders: riderIds.length });
      return { riders: riderIds.length, pushed: 0 };
    }
    pushed = await sendToTokens(tokens, {
      title: `New order ${payload.orderNum ?? ''}`.trim(),
      body: payload.deliver ? `Deliver to ${payload.deliver}` : 'Tap to view the order',
      data: toDataStrings({
        type: 'order:assigned',
        orderId,
        orderNum: payload.orderNum,
        pickup: payload.pickup,
        deliver: payload.deliver,
        payout: payload.payout,
        distance: payload.distance,
        pickupDistance: payload.pickupDistance,
        time: payload.time,
        items: payload.items,
      }),
    });
  } catch (err) {
    logger.error('[offer] broadcast push failed', { hubKey, orderId, error: (err as Error).message });
  }

  logger.info('[offer] broadcast to hub', { hubKey, orderId, riders: riderIds.length, pushed });
  return { riders: riderIds.length, pushed };
}

/**
 * Withdraws an offer once a rider has claimed it.
 *
 * Three channels, because they clear three different things:
 *   hub socket  → removes the card for anyone correctly joined to hub:{key}
 *   rider socket → personal `rider:{id}` rooms (hub-key aliases often diverge
 *                  from offerHubKey, so losers would keep a dead alert without this)
 *   push        → cancels the heads-up/full-screen alert on phones whose app is
 *                 backgrounded or killed, which the socket cannot reach at all
 *
 * `losingRiderIds` should exclude the winner so their own alert is not pulled
 * out from under them mid-accept.
 */
export async function withdrawOffer(
  hubKey: string,
  orderId: string,
  takenByRiderId: string,
  losingRiderIds: string[] = [],
): Promise<void> {
  const others = losingRiderIds.filter((id) => String(id) !== String(takenByRiderId));
  try {
    emitOrderTaken(hubKey, orderId, takenByRiderId);
    // First-accept-wins: every other online rider must drop the card immediately.
    for (const riderId of others) {
      emitToPicker(riderId, 'order:taken', { orderId, takenBy: takenByRiderId });
    }
  } catch (err) {
    logger.warn('[offer] withdraw socket failed', { hubKey, orderId, error: (err as Error).message });
  }

  if (others.length === 0) return;

  try {
    const tokenLists = await Promise.all(others.map((id) => getRiderTokens(id)));
    const tokens = [...new Set(tokenLists.flat())];
    if (tokens.length === 0) return;
    // Data-only: the app's background handler cancels the notification. There is
    // deliberately no title/body — this must never render as a notification.
    await sendToTokens(tokens, {
      title: '',
      body: '',
      data: toDataStrings({ type: 'order:taken', orderId }),
    });
    logger.info('[offer] withdrawal pushed', { orderId, riders: others.length, tokens: tokens.length });
  } catch (err) {
    logger.warn('[offer] withdraw push failed', { orderId, error: (err as Error).message });
  }
}

/**
 * XAPP-01: tell the assigned rider that the customer cancelled before pickup.
 *
 * Captured rider id is required — assignment fields are cleared before this
 * runs, so the event must be aimed at `rider:{id}` (never the hub room).
 * Never throws: cancel persistence must not roll back because a push failed.
 */
export function riderCancelNotice(
  cause: 'customer' | 'expiry' | 'rider' | undefined,
  orderNum?: string,
): { title: string; body: string } {
  const label = orderNum ? `Order ${orderNum}` : 'Your order';
  if (cause === 'expiry') {
    return {
      title: 'Order cancelled',
      body: `${label} was cancelled because it was not delivered within 2 hours.`,
    };
  }
  if (cause === 'rider') {
    return { title: 'Order cancelled', body: `${label} was cancelled.` };
  }
  return { title: 'Order cancelled', body: `${label} was cancelled by the customer.` };
}

export async function notifyRiderOrderCancelled(
  riderId: string,
  orderId: string,
  opts: { orderNum?: string; cause?: 'customer' | 'expiry' | 'rider' } = {},
): Promise<void> {
  if (!riderId || !orderId) return;

  const notice = riderCancelNotice(opts.cause, opts.orderNum);
  const body = {
    orderId,
    orderNum: opts.orderNum,
    status: 'cancelled',
    riderStage: 'cancelled',
    cause: opts.cause || 'customer',
  };

  try {
    emitToPicker(riderId, 'order:status', body);
  } catch (err) {
    logger.warn('[cancel] rider socket emit failed', {
      riderId,
      orderId,
      error: (err as Error).message,
    });
  }

  try {
    const tokens = await getRiderTokens(riderId);
    if (tokens.length === 0) {
      logger.warn('[cancel] rider has no push token', { riderId, orderId });
      return;
    }
    await sendToTokens(tokens, {
      title: notice.title,
      body: notice.body,
      data: toDataStrings({
        type: 'order:cancelled',
        orderId,
        orderNum: opts.orderNum,
        status: 'cancelled',
        riderStage: 'cancelled',
        cause: opts.cause || 'customer',
      }),
    });
    logger.info('[cancel] rider notified', { riderId, orderId, tokens: tokens.length });
  } catch (err) {
    logger.error('[cancel] rider push failed', { riderId, orderId, error: (err as Error).message });
  }
}
