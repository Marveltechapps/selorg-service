import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { Order } from '../orders/order.model';
import { orderFilter } from '../orders/order.repository';
import { runPostOrderIntegrations } from '../orders/fulfillment.service';
import { DARKSTORE_SPACING_KM, matchServingDarkStore } from '../store/darkstore-network';
import { adminAssignRider } from '../picker/picker.order.service';
import { createAdminOrderRefund } from '../orders/admin-refund.service';
import { z } from 'zod';
import { Product } from '../products/products.model';
import { CustomerUser } from '../auth/auth.model';
import { CustomerAddress } from '../addresses/addresses.model';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { ResponseFormatter } from '../../utils/response';
import { DarkStore } from '../store/dark-store.model';
import { HHDOrder, HHDUser, HHDItem, HHDBag, HHDPhoto, HHDAssignOrder, HHDAssignmentLog } from '../hhd/hhd.models';
import type { AssignmentAction } from '../hhd/hhd.models';
import { notifyHhdOrderAssignment } from '../hhd/hhd.notification.service';
import { PickerUser, PickerNotification } from '../picker/picker.models';
import { scopeKeys } from '../../middleware/scope.middleware';
import { identifiersForKeys } from '../locations/location-registry.service';
import { assertDarkStoreAccess } from './staff-scope';
import { decideDeliveryReview as decideDeliveryReviewRecord, listDeliveryReviews as listDeliveryReviewRecords } from '../picker/picker.delivery-review.service';

/**
 * Constrain an order filter to the caller's own stores.
 *
 * `storeId` used to be a purely optional query filter, so a location-scoped user who simply
 * omitted it saw every store's orders. For a scoped caller the store set is now imposed
 * regardless of what the request asks for; a global caller keeps the old narrowing behaviour.
 *
 * Orders reference a store by ObjectId while scopes carry codes, and the same store can appear
 * in `stores` and `dark_stores` under different _ids, so the filter matches any identifier that
 * can denote one of the caller's stores.
 */
export async function applyStoreScope(req: Request, filter: Record<string, unknown>): Promise<void> {
  const keys = scopeKeys(req, 'darkstore');

  if (keys === null) {
    // Global caller: may narrow to one store if it asks to.
    if (req.query.storeId) {
      const sid = String(req.query.storeId);
      filter.storeId = mongoose.Types.ObjectId.isValid(sid) ? new mongoose.Types.ObjectId(sid) : sid;
    }
    return;
  }

  const { ids, values } = await identifiersForKeys(keys);
  // Order.storeId is an ObjectId: a code in the filter makes find/countDocuments throw a CastError.
  const toObjectIds = (list: string[]) =>
    list.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(id));

  if (req.query.storeId) {
    const requested = String(req.query.storeId);
    const permitted = ids.includes(requested) || values.some((v) => v.toLowerCase() === requested.toLowerCase());
    if (!permitted) throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
    filter.storeId = mongoose.Types.ObjectId.isValid(requested)
      ? new mongoose.Types.ObjectId(requested)
      : { $in: toObjectIds((await identifiersForKeys([requested])).ids) };
    return;
  }

  filter.storeId = { $in: toObjectIds(ids) };
}


export async function listAdminOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
    const filter: Record<string, unknown> = { isAppReviewDemo: { $ne: true } };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.cancellationSource) filter.cancellationSource = String(req.query.cancellationSource);
    if (req.query.customerId) filter.userId = req.query.customerId;
    await applyStoreScope(req, filter);
    if (req.query.date) {
      // Interpret date as IST (UTC+5:30) — orders stored in UTC
      const day = String(req.query.date);
      filter.createdAt = {
        $gte: new Date(`${day}T00:00:00+05:30`),
        $lte: new Date(`${day}T23:59:59.999+05:30`),
      };
    }
    const [orders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Order.countDocuments(filter),
    ]);

    // Enrich with customer name and phone for admin display
    const userIds = [...new Set(orders.map((o) => String(o.userId)).filter(Boolean))];
    const users = userIds.length
      ? await CustomerUser.find({ _id: { $in: userIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name phoneNumber savedCheckoutContact')
          .lean()
      : [];
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const enriched = orders.map((o) => {
      const u = userMap.get(String(o.userId)) as { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } } | undefined;
      return {
        ...o,
        customer_name: u?.name || u?.savedCheckoutContact?.fullName || '',
        customer_phone: u?.phoneNumber || u?.savedCheckoutContact?.phone || '',
      };
    });

    res.status(200).json({ success: true, data: enriched, meta: { total, page, limit } });
  } catch (err) {
    next(err);
  }
}

export async function getAdminOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const order = await Order.findOne(
      orderFilter(id)
    ).lean();
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    await assertDarkStoreAccess(req, order.storeId);
    const user = order.userId
      ? await CustomerUser.findById(order.userId).select('name phoneNumber savedCheckoutContact').lean() as { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } } | null
      : null;
    const enriched = {
      ...order,
      customer_name: user?.name || user?.savedCheckoutContact?.fullName || '',
      customer_phone: user?.phoneNumber || user?.savedCheckoutContact?.phone || '',
    };
    res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

export async function listDeliveryReviews(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await listDeliveryReviewRecords(req);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function decideDeliveryReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const parsed = z.object({
      decision: z.enum(['approve', 'reject']),
      note: z.string().trim().max(500).optional(),
    }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, message: 'Choose approve or reject.' });
      return;
    }
    const data = await decideDeliveryReviewRecord(req, String(req.params.id), parsed.data.decision, parsed.data.note);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

/** Resolve a dark store's hubKey from its ObjectId. */
async function resolveHubKey(storeId: string): Promise<string | null> {
  const store = await DarkStore.findById(storeId).select('code').lean();
  return (store as unknown as { code?: string } | null)?.code ?? null;
}

/**
 * Pick tickets this dark store actually owns.
 * A ticket stamped with another hub still belongs here when the customer order's storeId does.
 * A ticket on this hub belongs elsewhere when that order was assigned to a different store.
 */
async function darkStoreTicketFilter(storeId: string, hubKey: string | null): Promise<Record<string, unknown> | null> {
  const oid = mongoose.Types.ObjectId.isValid(storeId) ? new mongoose.Types.ObjectId(storeId) : null;
  if (!hubKey && !oid) return null;
  const [ownedNumbers, foreignNumbers] = await Promise.all([
    oid ? Order.find({ storeId: oid }).distinct('orderNumber') : Promise.resolve([]),
    hubKey && oid
      ? Order.find({ offerHubKey: hubKey, storeId: { $exists: true, $ne: oid } }).distinct('orderNumber')
      : Promise.resolve([]),
  ]);
  const clauses: Record<string, unknown>[] = [];
  if (hubKey) clauses.push(foreignNumbers.length ? { hubKey, orderId: { $nin: foreignNumbers } } : { hubKey });
  if (ownedNumbers.length) clauses.push({ orderId: { $in: ownedNumbers } });
  if (!clauses.length) return null;
  return clauses.length === 1 ? clauses[0]! : { $or: clauses };
}

export async function listDarkstoreOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { storeId } = req.params;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 50));

    // Resolve hubKey from storeId so we can query hhd_orders by hubKey
    const hubKey = await resolveHubKey(storeId);
    const owned = await darkStoreTicketFilter(storeId, hubKey);
    if (!owned) {
      res.status(200).json({ success: true, data: [], meta: { total: 0, page, limit } });
      return;
    }

    const filter: Record<string, unknown> = { ...owned, isAppReviewDemo: { $ne: true } };

    if (req.query.status) filter.status = req.query.status;

    const [orders, total] = await Promise.all([
      HHDOrder.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      HHDOrder.countDocuments(filter),
    ]);

    // Enrich with picker name from hhd_users
    const pickerIds = [...new Set(orders.map((o) => o.userId?.toString()).filter(Boolean))] as string[];
    const pickers = pickerIds.length
      ? await HHDUser.find({ _id: { $in: pickerIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name mobile role')
          .lean()
      : [];
    const pickerMap = new Map(pickers.map((u) => [u._id.toString(), u]));

    // Enrich with the delivery rider, which lives on the customer order
    // (`pickerId`, set when a rider accepts the offer) rather than on the HHD
    // pick ticket. Two batched lookups: orders → riders.
    const orderNumbers = orders.map((o) => o.orderId).filter(Boolean) as string[];
    const customerOrders = orderNumbers.length
      ? ((await Order.find({ orderNumber: { $in: orderNumbers } })
          .select('orderNumber userId customerName customerPhone totalBill itemTotal paymentStatus paymentMethod items pickerId riderId riderStage status')
          .lean()) as Array<{
          orderNumber: string;
          userId?: unknown;
          customerName?: string;
          customerPhone?: string;
          totalBill?: number;
          itemTotal?: number;
          paymentStatus?: string;
          paymentMethod?: { displayLabel?: string };
          items?: unknown[];
          pickerId?: unknown;
          riderId?: string | null;
          riderStage?: string | null;
          status?: string;
        }>)
      : [];
    const customerUserIds = [
      ...new Set(customerOrders.map((co) => (co.userId ? String(co.userId) : '')).filter((id) => mongoose.Types.ObjectId.isValid(id))),
    ];
    const customerUsers = customerUserIds.length
      ? ((await CustomerUser.find({ _id: { $in: customerUserIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name phoneNumber savedCheckoutContact')
          .lean()) as Array<{ _id: mongoose.Types.ObjectId; name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } }>)
      : [];
    const customerUserById = new Map(customerUsers.map((user) => [String(user._id), user]));
    const customerByOrderNumber = new Map(customerOrders.map((co) => [co.orderNumber, co]));
    const riderIds = [
      ...new Set(
        customerOrders
          .map((co) => (co.pickerId ? String(co.pickerId) : co.riderId || ''))
          .filter((id) => id && mongoose.Types.ObjectId.isValid(id)),
      ),
    ];
    const riders = riderIds.length
      ? ((await PickerUser.find({ _id: { $in: riderIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name')
          .lean()) as Array<{ _id: mongoose.Types.ObjectId; name?: string }>)
      : [];
    const riderNameById = new Map(riders.map((r) => [String(r._id), r.name]));
    const riderByOrderNumber = new Map(
      customerOrders.map((co) => {
        const id = co.pickerId ? String(co.pickerId) : co.riderId || '';
        return [co.orderNumber, { id, name: riderNameById.get(id) || null, stage: co.riderStage ?? null }];
      }),
    );

    const enriched = orders.map((o) => {
      const picker = o.userId ? pickerMap.get(o.userId.toString()) : null;
      const rider = o.orderId ? riderByOrderNumber.get(o.orderId) : null;
      const customer = o.orderId ? customerByOrderNumber.get(o.orderId) : undefined;
      const account = customer?.userId ? customerUserById.get(String(customer.userId)) : undefined;
      const customerName = customer?.customerName || account?.name || account?.savedCheckoutContact?.fullName || '';
      const customerPhone = customer?.customerPhone || account?.phoneNumber || account?.savedCheckoutContact?.phone || '';
      return {
        _id: o._id,
        orderId: o.orderId,
        orderNumber: o.orderId,
        status: o.status,
        priority: o.priority,
        zone: o.zone,
        itemCount: o.itemCount || customer?.items?.length || 0,
        bagId: o.bagId,
        rackLocation: o.rackLocation,
        riderName: rider?.name || o.riderName || null,
        riderId: rider?.id || o.riderId || null,
        riderStage: rider?.stage ?? null,
        hubKey: o.hubKey,
        assignedAt: o.assignedAt,
        startedAt: o.startedAt,
        completedAt: o.completedAt,
        createdAt: o.createdAt,
        picker_name: (picker as unknown as { name?: string } | null)?.name ?? '',
        picker_mobile: (picker as unknown as { mobile?: string } | null)?.mobile ?? '',
        totalBill: customer?.totalBill ?? 0,
        itemTotal: customer?.itemTotal ?? 0,
        paymentStatus: customer?.paymentMethod?.displayLabel || customer?.paymentStatus || '',
        customerOrderStatus: customer?.status || '',
        customer_name: customerName,
        customer_phone: customerPhone,
      };
    });

    // Wrap via ResponseFormatter so handleResponse in apiClient unwraps to { data, meta }
    res.status(200).json(ResponseFormatter.success({ data: enriched, meta: { total, page, limit } }));
  } catch (err) {
    next(err);
  }
}

export async function getDarkstoreOrderKpis(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { storeId } = req.params;
    const hubKey = await resolveHubKey(storeId);
    const owned = await darkStoreTicketFilter(storeId, hubKey);
    if (!owned) {
      res.status(200).json({ success: true, data: { totalOrders: 0, totalRevenue: 0, byStatus: {} } });
      return;
    }

    const counts = await HHDOrder.aggregate([
      { $match: owned },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);

    const kpis: Record<string, number> = {};
    let totalOrders = 0;
    for (const row of counts) {
      kpis[String(row._id)] = row.count;
      totalOrders += row.count;
    }

    const tickets = await HHDOrder.find(owned).select('orderId').lean();
    const numbers = tickets.map((ticket) => ticket.orderId).filter(Boolean);
    const bills = numbers.length
      ? await Order.find({ orderNumber: { $in: numbers }, status: { $ne: 'cancelled' } }).select('totalBill').lean()
      : [];
    const totalRevenue = bills.reduce((sum, order) => sum + (Number(order.totalBill) || 0), 0);

    res.status(200).json(ResponseFormatter.success({ totalOrders, totalRevenue, byStatus: kpis }));
  } catch (err) {
    next(err);
  }
}

export async function getAdminOrderLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const order = await Order.findOne(
      orderFilter(id)
    ).select('timeline').lean();
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    const logs = (order.timeline ?? []).map((entry: Record<string, unknown>) => ({
      status: entry.status,
      timestamp: entry.timestamp,
      note: entry.note ?? '',
      actor: entry.actor ?? 'system',
    }));
    res.status(200).json({ success: true, data: logs });
  } catch (err) {
    next(err);
  }
}

/**
 * The delivery rider lives on the *customer* order, not the HHD pick ticket:
 * accepting an open offer sets `pickerId` on `orders` (see
 * `picker.order.service.acceptOffer`). The HHD `riderName`/`riderId` fields are
 * only ever filled when ops types a name on the device, so the admin modal has
 * to resolve the rider from the linked customer order or it shows nothing once a
 * delivery boy has accepted.
 */
type RiderDetail = {
  _id: string;
  name: string;
  phone: string | null;
  vehicleType?: string | null;
  vehicleNumber?: string | null;
  isOnline?: boolean;
  riderStage?: string | null;
  assignedAt?: Date | null;
  acceptedAt?: Date | null;
  arrivedAtStoreAt?: Date | null;
  pickedUpAt?: Date | null;
  deliveredAt?: Date | null;
  riderPayout?: number;
  etaMinutes?: number | null;
  distanceKm?: number | null;
  bagCode?: string | null;
  dispatchBay?: string | null;
};

async function resolveRiderForOrder(
  co: Record<string, unknown> | null,
  hhdOrder: Record<string, unknown>,
): Promise<RiderDetail | null> {
  const raw = co?.pickerId ?? co?.riderId ?? hhdOrder.riderId ?? null;
  const id = raw ? String(raw) : '';
  if (!id) return null;

  const rider = mongoose.Types.ObjectId.isValid(id)
    ? ((await PickerUser.findById(id)
        .select('name phone phoneIsPlaceholder vehicleType vehicleRegistrationNumber isOnline')
        .lean()) as {
        _id: mongoose.Types.ObjectId;
        name?: string;
        phone?: string;
        phoneIsPlaceholder?: boolean;
        vehicleType?: string;
        vehicleRegistrationNumber?: string;
        isOnline?: boolean;
      } | null)
    : null;

  return {
    _id: id,
    // A legacy free-string `riderId` (ops dashboard) carries no PickerUser row,
    // so fall back to whatever name the HHD order recorded.
    name: rider?.name || (hhdOrder.riderName as string | undefined) || 'Rider',
    phone: rider?.phoneIsPlaceholder ? null : rider?.phone ?? null,
    vehicleType: rider?.vehicleType ?? null,
    vehicleNumber: rider?.vehicleRegistrationNumber ?? null,
    isOnline: rider?.isOnline,
    riderStage: (co?.riderStage as string | null) ?? null,
    assignedAt: (co?.assignedAt as Date | null) ?? null,
    acceptedAt: (co?.acceptedAt as Date | null) ?? null,
    arrivedAtStoreAt: (co?.arrivedAtStoreAt as Date | null) ?? null,
    pickedUpAt: (co?.pickedUpAt as Date | null) ?? null,
    deliveredAt: (co?.deliveredAt as Date | null) ?? null,
    riderPayout: (co?.riderPayout as number | undefined) ?? 0,
    etaMinutes: (co?.etaMinutes as number | null) ?? null,
    distanceKm: (co?.distanceKm as number | null) ?? null,
    bagCode: (co?.bagCode as string | null) ?? null,
    dispatchBay: (co?.dispatchBay as string | null) ?? null,
  };
}

export async function getDarkstoreOrderDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;

    const hhdOrder = await HHDOrder.findOne({ orderId }).lean();
    if (!hhdOrder) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }

    // Picker details (HHD user)
    const picker = hhdOrder.userId
      ? await HHDUser.findById(hhdOrder.userId).select('name mobile role deviceId shift lastLogin').lean()
      : null;

    // Items picked for this HHD order
    const items = await HHDItem.find({ orderId }).sort({ createdAt: 1 }).lean();

    // Bag assigned
    const bag = await HHDBag.findOne({ orderId }).lean();

    // Photos taken
    const photos = await HHDPhoto.find({ orderId }).lean();

    // Resolve the linked customer order via multiple strategies
    type CU = { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } };
    async function enrichCustomerOrder(co: Record<string, unknown>): Promise<Record<string, unknown>> {
      const cu = co.userId
        ? await CustomerUser.findById(co.userId as string).select('name phoneNumber savedCheckoutContact').lean() as CU | null
        : null;
      return {
        ...co,
        customer_name: cu?.name || cu?.savedCheckoutContact?.fullName || '',
        customer_phone: cu?.phoneNumber || cu?.savedCheckoutContact?.phone || '',
      };
    }

    let customerOrder: Record<string, unknown> | null = null;
    try {
      // Strategy 1: HHD orderId matches customer orderNumber (real fulfillment flow)
      let co = await Order.findOne({ orderNumber: orderId }).lean() as Record<string, unknown> | null;

      // Strategy 2: HHD orderId is a valid ObjectId — direct _id lookup
      if (!co && mongoose.Types.ObjectId.isValid(orderId)) {
        co = await Order.findById(orderId).lean() as Record<string, unknown> | null;
      }

      // Strategy 3: via HHDAssignOrder which carries customerOrderId
      if (!co) {
        const assign = await HHDAssignOrder.findOne({ orderId }).lean();
        if (assign?.customerOrderId) {
          co = await Order.findById(assign.customerOrderId).lean() as Record<string, unknown> | null;
        }
      }

      if (co) {
        customerOrder = await enrichCustomerOrder(co);
      }
    } catch {
      // no customer order found — not an error
    }

    const rider = await resolveRiderForOrder(customerOrder, hhdOrder as unknown as Record<string, unknown>);

    const detail = {
      order: hhdOrder,
      picker,
      rider,
      items,
      bag,
      photos,
      customerOrder,
    };

    res.status(200).json(ResponseFormatter.success(detail));
  } catch (err) {
    next(err);
  }
}

/** Shared helper: find least-busy picker from a list */
async function findLeastBusyPicker(pickerIds: mongoose.Types.ObjectId[]) {
  const activeCounts = await HHDOrder.aggregate([
    { $match: { userId: { $in: pickerIds }, status: { $in: ['received', 'picking', 'bag_scanned', 'photo_verified', 'rack_assigned'] } } },
    { $group: { _id: '$userId', count: { $sum: 1 } } },
  ]);
  const countMap = new Map(activeCounts.map((r) => [String(r._id), r.count as number]));
  return { countMap };
}

/** Shared helper: write an assignment audit log entry */
async function logAssignment(entry: {
  orderId: string;
  hubKey?: string;
  action: AssignmentAction;
  fromPickerId?: mongoose.Types.ObjectId | null;
  fromPickerName?: string;
  toPickerId?: mongoose.Types.ObjectId | null;
  toPickerName?: string;
  adminId?: string;
  note?: string;
}) {
  await HHDAssignmentLog.create(entry);
}

const CLOSED_PICK_STATUSES = ['handed_off', 'completed'];
const CLOSED_ORDER_STATUSES = ['on-the-way', 'arrived', 'delivered', 'cancelled'];

/** Loads the pick ticket for a store-scoped assignment and rejects tickets that can no longer change hands. */
async function loadAssignableTicket(req: Request, storeId: string, orderId: string) {
  await assertDarkStoreAccess(req, storeId);
  const hubKey = await resolveHubKey(storeId);
  if (!hubKey) throw AppError.notFound('Store');
  const ticket = await HHDOrder.findOne({ orderId }).lean();
  if (!ticket) throw AppError.notFound('Order');
  if (ticket.hubKey && ticket.hubKey !== hubKey) {
    throw AppError.badRequest(`Order ${orderId} belongs to ${ticket.hubKey}, not ${hubKey}`);
  }
  if (CLOSED_PICK_STATUSES.includes(String(ticket.status))) {
    throw AppError.conflict(`Order ${orderId} has already left the store; the picker can no longer be changed`);
  }
  const customerOrder = await Order.findOne({ orderNumber: orderId }).select('status').lean();
  if (customerOrder && CLOSED_ORDER_STATUSES.includes(String(customerOrder.status))) {
    throw AppError.conflict(`Order ${orderId} is ${customerOrder.status}; the picker can no longer be changed`);
  }
  return { ticket, hubKey };
}

/** In-app message to the picker-app account linked to a handheld user (if any). */
async function notifyLinkedPicker(hhdUserId: unknown, title: string, body: string, data: Record<string, unknown>): Promise<void> {
  if (!hhdUserId) return;
  try {
    const account = await PickerUser.findOne({ hhdUserId }).select('_id').lean() as { _id: mongoose.Types.ObjectId } | null;
    if (!account) return;
    await PickerNotification.create({ userId: account._id, type: 'order.picker_assignment', title, body, data, read: false });
  } catch (err) {
    logger.warn('[AdminOrder] picker notification failed', { error: (err as Error).message });
  }
}

async function notifyPickerChange(orderId: string, toHhdUserId: unknown, fromHhdUserId: unknown): Promise<void> {
  await notifyHhdOrderAssignment(orderId, toHhdUserId, fromHhdUserId);
  await notifyLinkedPicker(toHhdUserId, 'New order to pick', `Order ${orderId} has been assigned to you.`, { orderId });
  if (fromHhdUserId && String(fromHhdUserId) !== String(toHhdUserId)) {
    await notifyLinkedPicker(fromHhdUserId, 'Order reassigned', `Order ${orderId} has been moved to another picker.`, { orderId });
  }
}

export async function listDarkstorePickersForStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { storeId } = req.params;
    const hubKey = await resolveHubKey(storeId);
    if (!hubKey) { res.status(200).json(ResponseFormatter.success([])); return; }

    // Only pickers who can actually take work: checked in on a started shift,
    // online, not on break and HSD-linked — the same rule HSD auto-assign uses.
    // With ?orderId= the picker who already owns that order is left out.
    const orderId = typeof req.query.orderId === 'string' ? req.query.orderId : '';
    let currentOwner: string | null = null;
    if (orderId) {
      const ticket = await HHDOrder.findOne({ orderId }).select('userId').lean();
      currentOwner = ticket?.userId ? String(ticket.userId) : null;
    }
    const { listAssignablePickers } = await import('../hhd/hhd.shift-assign');
    const pickers = await listAssignablePickers(hubKey, currentOwner);
    res.status(200).json(ResponseFormatter.success(pickers));
  } catch (err) { next(err); }
}

export async function assignPickerToOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { storeId, orderId } = req.params;
    const { pickerId, note } = req.body as { pickerId: string; note?: string };
    if (!pickerId) { res.status(400).json({ success: false, error: 'pickerId is required' }); return; }

    if (!mongoose.isValidObjectId(pickerId)) { res.status(400).json({ success: false, error: 'pickerId is invalid' }); return; }

    // The dashboard lists picker-app accounts; HHD tickets are owned by the linked handheld user.
    let picker = await HHDUser.findById(pickerId).lean();
    if (!picker) {
      const pickerUser = await PickerUser.findById(pickerId).select('name hhdUserId').lean() as { name?: string; hhdUserId?: mongoose.Types.ObjectId | null } | null;
      if (!pickerUser) { res.status(404).json({ success: false, error: 'Picker not found' }); return; }
      if (!pickerUser.hhdUserId) {
        res.status(409).json({ success: false, error: `${pickerUser.name || 'This picker'} has not signed in on a handheld device yet` });
        return;
      }
      picker = await HHDUser.findById(pickerUser.hhdUserId).lean();
      if (!picker) { res.status(404).json({ success: false, error: 'Linked handheld user not found' }); return; }
    }

    const { ticket: currentOrder, hubKey } = await loadAssignableTicket(req, storeId, orderId);
    const pickerName = (picker as unknown as { name?: string }).name || 'This picker';
    const pickerHub = (picker as unknown as { darkstore?: string }).darkstore;
    if (pickerHub && pickerHub !== hubKey) {
      throw AppError.badRequest(`${pickerName} works at ${pickerHub}, not ${hubKey}`);
    }
    if (currentOrder.userId && String(currentOrder.userId) === String(picker._id)) {
      throw AppError.conflict(`${pickerName} is already assigned to ${orderId}`);
    }
    // Same availability rule as the HSD auto-assign: no orders for pickers
    // who are not checked in and working.
    const { assertHhdPickerAssignable } = await import('../hhd/hhd.shift-assign');
    await assertHhdPickerAssignable(String(picker._id), pickerName);

    const isReassign = !!currentOrder.userId;
    const prevPickerId = currentOrder.userId ?? null;

    // Fetch previous picker name if reassigning
    let prevPickerName: string | undefined;
    if (prevPickerId) {
      const prev = await HHDUser.findById(prevPickerId).select('name').lean();
      prevPickerName = (prev as unknown as { name?: string } | null)?.name;
    }

    await HHDOrder.findOneAndUpdate(
      { orderId },
      { $set: { userId: picker._id, status: 'received', assignedAt: new Date() } },
    );

    await logAssignment({
      orderId,
      hubKey: hubKey ?? undefined,
      action: isReassign ? 'reassigned' : 'assigned',
      fromPickerId: prevPickerId as mongoose.Types.ObjectId | null,
      fromPickerName: prevPickerName,
      toPickerId: picker._id as mongoose.Types.ObjectId,
      toPickerName: (picker as unknown as { name?: string }).name,
      adminId: req.user?.userId,
      note,
    });
    await notifyPickerChange(orderId, picker._id, prevPickerId);

    // Picker assigned from dashboard → alert hub riders immediately.
    const { openHubRiderOfferOnPickerAssigned } = await import('../orders/fulfillment.service');
    await openHubRiderOfferOnPickerAssigned(orderId);

    res.status(200).json(ResponseFormatter.success({
      orderId,
      action: isReassign ? 'reassigned' : 'assigned',
      pickerName: (picker as unknown as { name?: string }).name,
      status: 'received',
    }));
  } catch (err) { next(err); }
}

export async function autoAssignPickerToOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { storeId, orderId } = req.params;
    const { ticket: currentOrder, hubKey } = await loadAssignableTicket(req, storeId, orderId);

    const { chooseOnShiftHhdPicker } = await import('../hhd/hhd.shift-assign');
    const best = await chooseOnShiftHhdPicker(String(currentOrder.hubKey || hubKey));
    if (!best) {
      res.status(409).json({ success: false, error: 'No picker is on shift for this store' });
      return;
    }
    if (currentOrder.userId && String(currentOrder.userId) === String(best.hhdUserId)) {
      throw AppError.conflict(`${best.name || 'The on-shift picker'} is already assigned to ${orderId}`);
    }

    const isReassign = !!currentOrder.userId;
    const prevPickerId = currentOrder.userId ?? null;
    let prevPickerName: string | undefined;
    if (prevPickerId) {
      const prev = await HHDUser.findById(prevPickerId).select('name').lean();
      prevPickerName = (prev as unknown as { name?: string } | null)?.name;
    }

    await HHDOrder.findOneAndUpdate(
      { orderId },
      { $set: { userId: new mongoose.Types.ObjectId(best.hhdUserId), status: 'received', assignedAt: new Date() } },
    );

    await logAssignment({
      orderId,
      hubKey,
      action: isReassign ? 'auto_reassigned' : 'auto_assigned',
      fromPickerId: prevPickerId as mongoose.Types.ObjectId | null,
      fromPickerName: prevPickerName,
      toPickerId: new mongoose.Types.ObjectId(best.hhdUserId),
      toPickerName: best.name,
      adminId: req.user?.userId,
      note: 'Assigned to the picker who is on shift',
    });
    await notifyPickerChange(orderId, best.hhdUserId, prevPickerId);

    // On-shift picker attached → alert hub riders immediately.
    const { openHubRiderOfferOnPickerAssigned } = await import('../orders/fulfillment.service');
    await openHubRiderOfferOnPickerAssigned(orderId);

    res.status(200).json(ResponseFormatter.success({
      orderId,
      action: isReassign ? 'auto_reassigned' : 'auto_assigned',
      pickerName: best.name,
      status: 'received',
    }));
  } catch (err) { next(err); }
}

export async function getDarkstoreOrderAssignmentLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;
    const logs = await HHDAssignmentLog.find({ orderId }).sort({ createdAt: -1 }).lean();
    res.status(200).json(ResponseFormatter.success(logs));
  } catch (err) { next(err); }
}

/**
 * GET /admin/orders/:id/assignable-riders — riders who can take this order now:
 * active, online, checked in on a started shift, not on break, not already on
 * a live delivery, excluding the rider who currently holds the order.
 */
export async function listAssignableRidersForOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await Order.findOne(orderFilter(req.params.id)).select('storeId pickerId').lean();
    if (!order) throw AppError.notFound('Order');
    await assertDarkStoreAccess(req, order.storeId);
    const { listAssignableRiders } = await import('../picker/picker.order.service');
    const riders = await listAssignableRiders(order.pickerId ? String(order.pickerId) : null);
    res.status(200).json(ResponseFormatter.success(riders));
  } catch (err) { next(err); }
}

/** GET /admin/orders/:id/assignable-pickers — on-shift pickers for the order's store, minus the current owner. */
export async function listAssignablePickersForOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await Order.findOne(orderFilter(req.params.id)).select('storeId orderNumber').lean();
    if (!order) throw AppError.notFound('Order');
    await assertDarkStoreAccess(req, order.storeId);
    const ticket = await HHDOrder.findOne({ orderId: order.orderNumber }).select('userId hubKey').lean();
    const hub = ticket?.hubKey || (order.storeId ? await resolveHubKey(String(order.storeId)) : null);
    const { listAssignablePickers } = await import('../hhd/hhd.shift-assign');
    const pickers = await listAssignablePickers(hub, ticket?.userId ? String(ticket.userId) : null);
    res.status(200).json(ResponseFormatter.success(pickers));
  } catch (err) { next(err); }
}

export async function assignRiderToAdminOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const { riderId, note } = req.body as { riderId?: string; note?: string };
    if (!riderId) throw AppError.badRequest('riderId is required');
    const order = await Order.findOne(orderFilter(id)).select('storeId').lean();
    if (!order) throw AppError.notFound('Order');
    await assertDarkStoreAccess(req, order.storeId);
    const result = await adminAssignRider(id, riderId, { note });
    logger.info('[AdminOrder] rider assigned', { ...result, adminId: req.user?.userId });
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

const adminRefundSchema = z.object({
  amount: z.coerce.number().positive('Enter a refund amount greater than 0'),
  method: z.enum(['original_payment', 'wallet']),
  reasonCode: z.enum(['item_damaged', 'expired', 'late_delivery', 'wrong_item', 'customer_cancelled', 'item_not_available', 'quality_issue', 'partial_delivery', 'other']),
  reasonText: z.string().trim().min(1).max(200),
  note: z.string().trim().max(1000).optional(),
});

export async function createAdminOrderRefundHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const parsed = adminRefundSchema.safeParse(req.body);
    if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid refund request');
    const order = await Order.findOne(orderFilter(req.params.id)).select('storeId').lean();
    if (!order) throw AppError.notFound('Order');
    await assertDarkStoreAccess(req, order.storeId);
    const staff = req.user?.name || req.user?.email;
    const result = await createAdminOrderRefund(req.params.id, parsed.data, staff ? `admin · ${staff}` : 'admin');
    logger.info('[AdminOrder] refund queued', { ...result, adminId: req.user?.userId });
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function placeOrderOnBehalf(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { customerId, items, paymentMethod, deliveryNotes, couponCode } = req.body as {
      customerId?: string;
      items: { productId: string; quantity: number }[];
      paymentMethod?: string;
      deliveryNotes?: string;
      couponCode?: string;
    };

    if (!customerId) throw AppError.badRequest('customerId is required');
    if (!Array.isArray(items) || items.length === 0) throw AppError.badRequest('items must be a non-empty array');

    const customer = await CustomerUser.findById(customerId).lean();
    if (!customer) throw AppError.notFound('Customer');

    // Resolve product details and build order lines
    const productIds = items.map((i) => i.productId);
    const products = await Product.find({ _id: { $in: productIds } }).lean();
    const productMap = new Map(products.map((p) => [String(p._id), p]));

    const orderItems: Record<string, unknown>[] = [];
    let subtotal = 0;

    for (const item of items) {
      const product = productMap.get(item.productId);
      if (!product) throw AppError.badRequest(`Product ${item.productId} not found`);
      const qty = Math.max(1, item.quantity || 1);
      const price = Number(product.price || 0);
      const lineTotal = price * qty;
      subtotal += lineTotal;
      orderItems.push({
        productId: new mongoose.Types.ObjectId(item.productId),
        productName: product.name,
        variantSize: String(product.size || product.uom || '1 unit'),
        quantity: qty,
        price,
        originalPrice: Number(product.mrp || price),
        image: product.imageUrl || product.thumbnailUrl || '',
        itemStatus: 'pending',
        substituteProductName: '',
      });
    }

    // Use customer's first delivery address if available
    const address = await CustomerAddress.findOne({ userId: customerId }).lean();
    const pin = address as { latitude?: number; longitude?: number } | null;
    if (pin?.latitude == null || pin?.longitude == null) {
      throw AppError.badRequest('The customer address needs a map pin inside a dark store area.');
    }
    const serving = await matchServingDarkStore(Number(pin.latitude), Number(pin.longitude));
    if (!serving) {
      throw AppError.badRequest(`That address is outside every dark store's ${DARKSTORE_SPACING_KM} km area.`);
    }

    const orderNumber = `ADM-${Date.now().toString(36).toUpperCase()}`;
    const paymentMethodType = paymentMethod ?? 'cash';

    const created = await Order.create({
      userId: new mongoose.Types.ObjectId(customerId),
      orderNumber,
      status: 'pending',
      timeline: [{ status: 'pending', timestamp: new Date(), note: `Placed by admin for ${serving.code}`, actor: 'admin' }],
      storeId: serving.id,
      offerHubKey: serving.code,
      distanceKm: serving.distanceKm,
      customerName: customer.name || '',
      customerPhone: customer.phoneNumber || '',
      items: orderItems,
      itemTotal: subtotal,
      deliveryFee: 0,
      totalTax: 0,
      discount: 0,
      totalBill: subtotal,
      paymentMethod: { methodType: paymentMethodType, displayLabel: paymentMethodType === 'cash' ? 'Cash on Delivery' : paymentMethodType },
      deliveryAddress: address
        ? {
            line1: (address as Record<string, unknown>).line1,
            line2: (address as Record<string, unknown>).line2,
            city: (address as Record<string, unknown>).city,
            pincode: (address as Record<string, unknown>).pincode,
            latitude: pin.latitude,
            longitude: pin.longitude,
          }
        : null,
      deliveryNotes: deliveryNotes || '',
      checkoutCouponCode: couponCode || undefined,
    });

    await runPostOrderIntegrations(customerId, { id: String(created._id) });
    const order = await Order.findById(created._id).lean();

    logger.info('[AdminOrder] placed on behalf', { orderId: String(created._id), customerId, adminId: req.user?.userId });
    res.status(201).json({ success: true, data: order });
  } catch (err) {
    next(err);
  }
}
