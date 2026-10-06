import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { PickerUser } from '../picker/picker.models';
import { HHDOrder, HHDBag, HHDItem, HHDRack, HHDUser } from './hhd.models';
import { ORDER_STATUS } from './hhd.constants';
import { deriveZoneFromRackIdentifier } from './hhd.mappers';
import { releaseOtherRackSlots } from '../orders/fulfillment.service';

/**
 * PUT /admin/picker-users/:pickerUserId/link
 * Body: { hhdUserId: ObjectId | null }
 *
 * Links (or unlinks) a PickerUser to an HHDUser by setting picker_users.hhdUserId.
 */
export async function linkPickerUserToHhd(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { pickerUserId } = req.params;
    let { hhdUserId } = req.body as { hhdUserId?: string | null };

    if (!mongoose.Types.ObjectId.isValid(pickerUserId)) {
      return next(new AppError('Invalid picker user ID', 400, 'BAD_REQUEST'));
    }

    let resolvedHhdUserId: mongoose.Types.ObjectId | null = null;
    if (hhdUserId !== null && hhdUserId !== undefined) {
      if (mongoose.Types.ObjectId.isValid(hhdUserId)) {
        resolvedHhdUserId = new mongoose.Types.ObjectId(hhdUserId);
      } else {
        return next(new AppError('Invalid hhdUserId', 400, 'BAD_REQUEST'));
      }
    }

    const pickerUser = await PickerUser.findByIdAndUpdate(
      pickerUserId,
      { $set: { hhdUserId: resolvedHhdUserId } },
      { new: true },
    );

    if (!pickerUser) {
      return next(new AppError('Picker user not found', 404, 'NOT_FOUND'));
    }

    res.status(200).json({
      success: true,
      data: {
        pickerUserId: (pickerUser._id as { toString(): string }).toString(),
        hhdUserId: pickerUser.hhdUserId ? pickerUser.hhdUserId.toString() : null,
      },
    });
  } catch (error) {
    next(error);
  }
}

// ─── Admin bags list ──────────────────────────────────────────────────────────

/**
 * GET /admin/bags
 * Query: date (YYYY-MM-DD, default today), limit, page
 *
 * Returns HHD bags joined with their order, item counts, and picker name.
 * Used by the admin dashboard Bags page.
 */
export async function adminListBags(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { date, page: pageQ, limit: limitQ } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(pageQ, 10) || 1);
    const limit = Math.min(200, parseInt(limitQ, 10) || 100);

    // Date filter on bag creation
    const dateFilter: Record<string, unknown> = {};
    if (date) {
      const start = new Date(`${date}T00:00:00.000Z`);
      const end = new Date(`${date}T23:59:59.999Z`);
      dateFilter.createdAt = { $gte: start, $lte: end };
    } else {
      // default: today (local midnight)
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      dateFilter.createdAt = { $gte: todayStart };
    }

    const [bags, total] = await Promise.all([
      HHDBag.find(dateFilter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      HHDBag.countDocuments(dateFilter),
    ]);

    if (!bags.length) {
      res.json(ResponseFormatter.success({ data: [], pagination: { page, limit, total: 0 } }));
      return;
    }

    const orderIds = bags.map((b) => b.orderId);

    const [orders, itemCounts] = await Promise.all([
      HHDOrder.find({ orderId: { $in: orderIds } }).lean(),
      HHDItem.aggregate([
        { $match: { orderId: { $in: orderIds } } },
        {
          $group: {
            _id: '$orderId',
            total: { $sum: 1 },
            scanned: { $sum: { $cond: [{ $in: ['$status', ['scanned', 'found', 'completed', 'substituted']] }, 1, 0] } },
            exceptions: { $sum: { $cond: [{ $eq: ['$status', 'not_found'] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const orderMap = new Map(orders.map((o) => [o.orderId, o]));
    const countMap = new Map(itemCounts.map((c: { _id: string; total: number; scanned: number; exceptions: number }) => [c._id, c]));

    // Resolve picker names
    const pickerIds = [...new Set(orders.map((o) => o.userId?.toString()).filter(Boolean))] as string[];
    const pickerUsers = pickerIds.length
      ? await HHDUser.find({ _id: { $in: pickerIds.map((id) => new mongoose.Types.ObjectId(id)) } }).select('name').lean()
      : [];
    const pickerMap = new Map(pickerUsers.map((u) => [u._id.toString(), u.name ?? '—']));

    function deriveStatus(order: typeof orders[number] | undefined, exceptionCount: number): string {
      if (!order) return exceptionCount > 0 ? 'exception' : 'pending';
      const s = order.status;
      if (s === ORDER_STATUS.HANDED_OFF) return 'rider_picked';
      if (exceptionCount > 0) return 'exception';
      if (s === ORDER_STATUS.RACK_ASSIGNED) return 'racked';
      if (s === ORDER_STATUS.COMPLETED && order.rackLocation) return 'racked';
      if (s === ORDER_STATUS.PHOTO_VERIFIED || s === ORDER_STATUS.BAG_SCANNED) return 'awaiting_rack';
      if (s === ORDER_STATUS.PICKING || s === ORDER_STATUS.RECEIVED) return 'picking';
      return 'pending';
    }

    const data = bags.map((bag) => {
      const order = orderMap.get(bag.orderId);
      const counts = countMap.get(bag.orderId);
      const pickerId = order?.userId?.toString() ?? '';
      const riderId = order?.riderId || order?.targetRiderId || '';
      return {
        bagId: bag.bagId,
        barcode: bag.bagId,
        orderId: bag.orderId,
        store: order?.hubKey ?? '—',
        pickerId: pickerId || '—',
        picker: pickerId ? (pickerMap.get(pickerId) ?? '—') : '—',
        scannedCount: counts?.scanned ?? 0,
        totalCount: counts?.total ?? order?.itemCount ?? 0,
        rack: order?.rackLocation || order?.targetRackCode || '—',
        riderId: riderId || '—',
        riderName: order?.riderName || order?.targetRiderName || '—',
        status: deriveStatus(order, counts?.exceptions ?? 0),
        createdAt: bag.createdAt,
      };
    });

    res.json(ResponseFormatter.success({ data, pagination: { page, limit, total } }));
  } catch (err) {
    next(err);
  }
}

// ─── Admin assign rack ────────────────────────────────────────────────────────

/**
 * PATCH /admin/bags/:orderId/rack
 * Body: { rackCode: string }  — e.g. "Rack-A1-Slot3"
 *
 * Admin override: assigns an order to a rack slot without going through the picker QR scan.
 * Marks the HHDRack slot as occupied and updates the HHDOrder.rackLocation.
 */
export async function adminAssignRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;
    const { rackCode } = req.body as { rackCode?: string };

    if (!rackCode?.trim()) {
      return next(new AppError('rackCode is required (e.g. Rack-A1-Slot3)', 400, 'VALIDATION_ERROR'));
    }

    // Parse rackCode: "Rack-A1-Slot3"
    const match = rackCode.trim().match(/^Rack-([A-Z0-9]+)-Slot(\d+)$/i);
    if (!match) {
      return next(new AppError('Invalid rackCode format. Expected: Rack-{identifier}-Slot{number}', 400, 'INVALID_RACK_CODE'));
    }
    const rackIdentifier = match[1].toUpperCase();
    const slotNumber = parseInt(match[2], 10);
    const parsedRackCode = `Rack-${rackIdentifier}-Slot${slotNumber}`;

    const order = await HHDOrder.findOne({ orderId });
    if (!order) {
      return next(new AppError(`Order not found: ${orderId}`, 404, 'NOT_FOUND'));
    }

    // Find or create the HHDRack slot
    let rack = await HHDRack.findOne({ rackIdentifier, slotNumber });
    if (!rack) {
      const zone = deriveZoneFromRackIdentifier(rackIdentifier);
      rack = await HHDRack.create({
        rackCode: parsedRackCode,
        rackIdentifier,
        slotNumber,
        location: `${rackIdentifier}-Slot${slotNumber}`,
        zone,
        isAvailable: true,
      });
    }

    if (!rack.isAvailable && rack.currentOrderId && rack.currentOrderId !== orderId) {
      return next(new AppError(`Slot ${parsedRackCode} is occupied by order ${rack.currentOrderId}`, 409, 'RACK_OCCUPIED'));
    }

    const now = new Date();
    rack.isAvailable = false;
    rack.currentOrderId = orderId;
    rack.riderName = order.riderName ?? 'Admin assigned';
    rack.assignedAt = now;
    await rack.save();
    await releaseOtherRackSlots(orderId, rack._id);

    order.rackLocation = parsedRackCode;
    order.targetRackCode = parsedRackCode;
    if (order.status !== ORDER_STATUS.COMPLETED && order.status !== ORDER_STATUS.HANDED_OFF) {
      order.status = ORDER_STATUS.RACK_ASSIGNED;
    }
    await order.save();

    res.json(ResponseFormatter.success({
      orderId,
      rackCode: parsedRackCode,
      rackIdentifier,
      slotNumber,
      assignedAt: now,
    }, 'Rack assigned'));
  } catch (err) {
    next(err);
  }
}
