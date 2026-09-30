import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { eventBus } from '../../events/eventBus';
import { EVENT_TYPES } from '../../events/eventTypes';
import {
  HHDRack,
  HHDCompletedOrder,
  HHDPhoto,
  HHDAssignOrder,
  ensurePerStoreRackSlots,
  HHDItem,
  HHDUser,
} from './hhd.models';
import { ORDER_STATUS, ITEM_STATUS } from './hhd.constants';
import { markAssignmentCompleted, touchAssignment } from './hhd.assignment.service';
import { deriveZoneFromRackIdentifier, formatRackSlot } from './hhd.mappers';
import { assertOrderTransition } from './hhd.order-state';
import { readIdempotencyKey, withHhdIdempotency } from './hhd.idempotency';
import * as fulfillment from '../orders/fulfillment.service';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { syncHsdStatusToOrder } from '../../services/hsdSync.service';
import { StagingRack, DarkStore } from '../store/dark-store.model';
import { assertAllItemsResolved, assertRackMatchesOrder } from './hhd.scan-guards';

interface ParsedSlotScan {
  kind: 'slot';
  rackIdentifier: string;
  slotNumber: number;
  riderName: string;
  rackCode: string;
}

interface ParsedRackBarcode {
  kind: 'barcode';
  storeCode: string;
  rackIdentifier: string;
  barcodeValue: string;
}

type ParsedRackScan = ParsedSlotScan | ParsedRackBarcode;

function slotScan(identifier: string, slotRaw: string, riderName: string): ParsedSlotScan {
  const rackIdentifier = identifier.toUpperCase();
  const slotNumber = parseInt(slotRaw, 10);
  if (!Number.isFinite(slotNumber) || slotNumber < 1) {
    throw new AppError('Invalid slot number in rack barcode', 400, 'INVALID_RACK_QR');
  }
  return {
    kind: 'slot',
    rackIdentifier,
    slotNumber,
    riderName: riderName.trim(),
    rackCode: `Rack-${rackIdentifier}-Slot${slotNumber}`,
  };
}

/**
 * Accepts a CODE128 rack barcode or a typed rack code.
 * Slot barcode: RA1-S1 (spaces optional; also Rack-A1-Slot3)
 * Rack barcode: RACK-{store code}-{identifier}, store codes may contain hyphens
 * Legacy QR (rider in parentheses) is still accepted.
 */
function parseRackScan(raw: string): ParsedRackScan {
  const trimmed = raw.trim();
  const withRider = trimmed.match(/^Rack-([A-Z0-9]+)-Slot(\d+)\s*\(([^)]+)\)$/i);
  if (withRider) {
    return slotScan(withRider[1], withRider[2], withRider[3]);
  }
  const slot = trimmed.match(/^Rack-([A-Z0-9]+)-Slot(\d+)$/i);
  if (slot) {
    return slotScan(slot[1], slot[2], '');
  }
  const display = trimmed.match(/^R([A-Z0-9]+)\s*-\s*S(\d+)$/i);
  if (display) {
    return slotScan(display[1], display[2], '');
  }
  const barcode = trimmed.toUpperCase().match(/^RACK-(.+)-([A-Z0-9]+)$/);
  if (barcode) {
    const storeCode = barcode[1].toUpperCase();
    const rackIdentifier = barcode[2].toUpperCase();
    return {
      kind: 'barcode',
      storeCode,
      rackIdentifier,
      barcodeValue: `RACK-${storeCode}-${rackIdentifier}`,
    };
  }
  throw new AppError(
    'Invalid rack barcode. Scan the rack barcode or enter the rack code (RA1-S1).',
    400,
    'INVALID_RACK_QR',
  );
}

function storeRackCode(storeCode: string, rackIdentifier: string, slotNumber: number): string {
  return `Rack-${storeCode}-${rackIdentifier}-Slot${slotNumber}`;
}

async function storeCodeForHub(hub: string): Promise<string> {
  const raw = hub.trim();
  if (!raw) return '';
  const clauses: Record<string, unknown>[] = [{ code: raw }, { code: raw.toUpperCase() }];
  if (mongoose.isValidObjectId(raw)) {
    clauses.push({ _id: raw }, { warehouseId: new mongoose.Types.ObjectId(raw) });
  }
  const store = await DarkStore.findOne({ $or: clauses }).select('code').lean();
  return store ? String(store.code || '').toUpperCase() : '';
}

function serializeRack(rack: {
  rackCode: string;
  rackIdentifier: string;
  slotNumber: number;
  zone: string;
  riderName?: string | null;
  riderId?: string | null;
  assignedAt?: Date | null;
  isAvailable?: boolean;
  currentOrderId?: string | null;
  location?: string;
}) {
  return {
    code: rack.rackCode,
    slot: formatRackSlot(rack.rackIdentifier, rack.slotNumber),
    rider: rack.riderName ?? null,
    riderId: rack.riderId ?? null,
    zone: rack.zone,
    assignedAt: rack.assignedAt ?? null,
    isAvailable: rack.isAvailable,
    currentOrderId: rack.currentOrderId ?? null,
    location: rack.location,
  };
}

/**
 * POST /racks/scan
 * Body: { qrCode, orderId, riderId?, pickTime? }
 * qrCode is the rack barcode value (Rack-A1-Slot3 or RACK-STORE-A1).
 */
export async function scanRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User ID is required', 401, 'AUTH_REQUIRED'));
    }

    const { qrCode, orderId, riderId, pickTime } = req.body as {
      qrCode?: string;
      orderId?: string;
      riderId?: string;
      pickTime?: number;
    };

    if (!qrCode || !orderId) {
      return next(new AppError('Please provide qrCode and orderId', 400, 'VALIDATION_ERROR'));
    }

    const idempotencyKey = readIdempotencyKey(req);
    const result = await withHhdIdempotency(
      userId,
      'racks.scan',
      idempotencyKey,
      async () => {
        const parsed = parseRackScan(qrCode);

        const order = await touchAssignment(orderId, userId);

        if (!order.bagId) {
          throw new AppError(`Scan a bag for order ${orderId} first`, 409, 'BAG_NOT_SCANNED');
        }
        await assertAllItemsResolved(orderId);
        const verifiedPhoto = await HHDPhoto.findOne({
          orderId,
          bagId: order.bagId,
          verified: true,
        });
        if (!verifiedPhoto) {
          throw new AppError(
            'Proof photo must be verified before rack assignment',
            409,
            'PHOTO_NOT_VERIFIED',
          );
        }
        const ticketId = String(order.orderId);
        await ensurePerStoreRackSlots();

        let rackIdentifier: string;
        let slotNumber: number;
        let parsedRackCode: string;
        let riderName: string;
        let storeCode: string;
        let stagingBarcode: string;

        if (parsed.kind === 'slot') {
          storeCode = await storeCodeForHub(String(order.hubKey || ''));
          if (!storeCode) {
            throw new AppError(
              'Scan the rack barcode printed for this dark store.',
              400,
              'INVALID_RACK_QR',
            );
          }
          const staging = await StagingRack.findOne({
            darkStoreCode: { $regex: `^${storeCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
            rackIdentifier: parsed.rackIdentifier,
            status: 'active',
          }).lean();
          if (!staging) {
            throw new AppError(
              `Rack ${parsed.rackIdentifier} is not set up at this dark store.`,
              404,
              'INVALID_RACK_QR',
            );
          }
          rackIdentifier = String(staging.rackIdentifier).toUpperCase();
          slotNumber = parsed.slotNumber;
          stagingBarcode = String(staging.barcode || '').toUpperCase();
          parsedRackCode = storeRackCode(storeCode, rackIdentifier, slotNumber);
          riderName = parsed.riderName;
        } else {
          const staging = await StagingRack.findOne({
            barcode: parsed.barcodeValue,
            status: 'active',
          }).lean();
          if (!staging) {
            throw new AppError(
              `Rack barcode ${parsed.barcodeValue} was not found`,
              404,
              'INVALID_RACK_QR',
            );
          }
          storeCode = String(staging.darkStoreCode || '').toUpperCase();
          rackIdentifier = String(staging.rackIdentifier).toUpperCase();
          stagingBarcode = String(staging.barcode || parsed.barcodeValue).toUpperCase();
          const bagSlots = Math.max(1, Number(staging.bagSlots) || 1);
          const rows = await HHDRack.find({ storeCode, rackIdentifier })
            .select('slotNumber isAvailable currentOrderId')
            .lean();
          let chosen = 0;
          for (let n = 1; n <= bagSlots; n += 1) {
            const row = rows.find((r) => r.slotNumber === n);
            if (!row || row.isAvailable) {
              chosen = n;
              break;
            }
          }
          slotNumber = chosen || 1;
          parsedRackCode = storeRackCode(storeCode, rackIdentifier, slotNumber);
          riderName = '';
        }

        if (!storeCode) {
          throw new AppError('This rack is not linked to a dark store.', 409, 'INVALID_RACK_QR');
        }

        if (!riderName) {
          riderName =
            String(order.riderName || order.targetRiderName || '').trim() || 'Packing';
        }

        const customer = await fulfillment.findCustomerOrderByHhdOrderId(ticketId);
        assertRackMatchesOrder(
          { rackCode: parsedRackCode, riderName },
          order,
          customer?.dispatchBay,
        );

        let rack = await HHDRack.findOne({ storeCode, rackIdentifier, slotNumber });
        if (!rack) {
          const zone = deriveZoneFromRackIdentifier(rackIdentifier);
          rack = await HHDRack.create({
            rackCode: parsedRackCode,
            storeCode,
            barcode: stagingBarcode,
            rackIdentifier,
            slotNumber,
            location: `${storeCode}-${rackIdentifier}-Slot${slotNumber}`,
            zone,
            isAvailable: true,
          });
        }

        if (!rack.isAvailable && rack.currentOrderId && rack.currentOrderId !== ticketId) {
          const held = await fulfillment.rackSlotHeldForRider(String(rack.currentOrderId));
          if (held) {
            throw new AppError(
              `Rack ${parsedRackCode} is not available. Currently assigned to order ${rack.currentOrderId}`,
              409,
              'RACK_OCCUPIED',
            );
          }
          rack.isAvailable = true;
          rack.currentOrderId = undefined;
          await rack.save();
        }

        const completedAt = new Date();
        let pickTimeSeconds: number;
        if (typeof pickTime === 'number' && Number.isFinite(pickTime) && pickTime > 0) {
          // Client may send seconds; treat as seconds when large, else accept as seconds explicitly per contract
          pickTimeSeconds = Math.round(pickTime);
        } else if (order.startedAt) {
          pickTimeSeconds = Math.max(
            0,
            Math.round((completedAt.getTime() - new Date(order.startedAt).getTime()) / 1000),
          );
        } else if (order.pickTimeSeconds != null) {
          pickTimeSeconds = Math.round(Number(order.pickTimeSeconds));
        } else if (order.pickTime != null) {
          pickTimeSeconds = Math.round(Number(order.pickTime) * 60);
        } else {
          pickTimeSeconds = 0;
        }

        const pickTimeMinutes = Math.round((pickTimeSeconds / 60) * 100) / 100;

        // Canonical warehouse path: photo_verified → rack_assigned → completed (handover).
        if (order.status === ORDER_STATUS.PHOTO_VERIFIED) {
          assertOrderTransition(order.status, ORDER_STATUS.RACK_ASSIGNED);
          order.status = ORDER_STATUS.RACK_ASSIGNED;
        } else if (
          order.status !== ORDER_STATUS.RACK_ASSIGNED &&
          order.status !== ORDER_STATUS.COMPLETED &&
          order.status !== ORDER_STATUS.HANDED_OFF
        ) {
          assertOrderTransition(order.status, ORDER_STATUS.COMPLETED);
        }

        rack.storeCode = storeCode;
        rack.barcode = stagingBarcode || rack.barcode;
        rack.isAvailable = false;
        rack.currentOrderId = ticketId;
        rack.riderName = riderName;
        if (riderId) rack.riderId = riderId;
        rack.assignedAt = completedAt;
        await rack.save();

        order.rackLocation = parsedRackCode;
        order.targetRackCode = parsedRackCode;
        order.riderName = riderName;
        order.targetRiderName = riderName;
        if (riderId) {
          order.riderId = riderId;
          order.targetRiderId = riderId;
        }
        order.pickTimeSeconds = pickTimeSeconds;
        order.pickTime = pickTimeMinutes;
        await order.save();

        const hub = await fulfillment.resolveHhdHub(userId);
        // Persist rack on CustomerOrder.dispatchBay so Rider App shows the same location.
        await fulfillment.completeHandover({
          hhdOrderId: ticketId,
          scannedBy: userId,
          hub,
          bagId: order.bagId || null,
          packageId: order.bagId || orderId,
          dispatchBay: parsedRackCode,
          rackCode: parsedRackCode,
        });

        if (order.status !== ORDER_STATUS.COMPLETED && order.status !== ORDER_STATUS.HANDED_OFF) {
          if (order.status === ORDER_STATUS.RACK_ASSIGNED) {
            assertOrderTransition(order.status, ORDER_STATUS.COMPLETED);
          }
          order.status = ORDER_STATUS.COMPLETED;
        }
        order.completedAt = completedAt;
        await order.save();

        const lineCount = Number(order.lineCount ?? order.itemCount ?? 0);
        const unitCount = Number(order.unitCount ?? order.itemCount ?? 0);
        const [items, picker] = await Promise.all([
          HHDItem.find({ orderId }).select('status scannedQuantity').lean(),
          HHDUser.findById(userId).select('name').lean(),
        ]);
        const scanSummary = {
          lines: items.length,
          units: unitCount,
          scannedUnits: items.reduce((sum, it) => sum + Number(it.scannedQuantity || 0), 0),
          notFoundLines: items.filter((it) => it.status === ITEM_STATUS.NOT_FOUND).length,
          substitutedLines: items.filter((it) => it.status === ITEM_STATUS.SUBSTITUTED).length,
        };

        await HHDCompletedOrder.findOneAndUpdate(
          { orderId },
          {
            $set: {
              orderId: order.orderId,
              userId: order.userId,
              zone: order.zone,
              status: ORDER_STATUS.COMPLETED,
              itemCount: order.itemCount,
              lineCount,
              unitCount,
              targetTime: order.targetTime,
              pickTime: pickTimeMinutes,
              pickTimeSeconds,
              bagId: order.bagId,
              rackLocation: parsedRackCode,
              riderName,
              riderId: riderId ?? order.riderId,
              assignedAt: order.assignedAt,
              slaDueAt: order.slaDueAt,
              recommendedBagSize: order.recommendedBagSize,
              startedAt: order.startedAt,
              completedAt,
              rackAssignedAt: completedAt,
              hubKey: order.hubKey ?? hub ?? null,
              pickerName: (picker as { name?: string } | null)?.name ?? null,
              acceptedAt: order.acceptedAt ?? null,
              pickCompletedAt: order.pickCompletedAt ?? null,
              scanSummary,
            },
          },
          { upsert: true, new: true },
        );

        await markAssignmentCompleted(orderId, userId);

        await HHDAssignOrder.findOneAndUpdate(
          { orderId },
          {
            $set: {
              orderId,
              userId: order.userId,
              status: 'handed_off',
              completedAt,
              handedOver: true,
            },
          },
          { upsert: true },
        );

        eventBus.emit(EVENT_TYPES.ORDER_PICKED, {
          orderId,
          userId,
          rackCode: parsedRackCode,
          dispatchBay: parsedRackCode,
          hubKey: hub || DEFAULT_HUB_KEY,
          offerHubKey: hub || DEFAULT_HUB_KEY,
        });

        // Racking is the "ready for pickup" signal — mirror it to the customer
        // order so the waiting rider sees the bag is collectable.
        void syncHsdStatusToOrder(orderId, ORDER_STATUS.RACK_ASSIGNED);

        const body = {
          rack: {
            code: rack.rackCode,
            slot: formatRackSlot(rack.rackIdentifier, rack.slotNumber),
            rider: riderName,
            riderId: riderId ?? rack.riderId ?? null,
            zone: rack.zone,
            assignedAt: completedAt,
          },
          order: {
            id: order.orderId,
            status: ORDER_STATUS.COMPLETED,
            completedAt,
            pickTimeSeconds,
          },
        };

        return { body, statusCode: 200 };
      },
    );

    res
      .status(result.statusCode)
      .json(ResponseFormatter.success(result.body, 'Rack assigned. Order completed.'));
  } catch (error) {
    next(error);
  }
}

/**
 * GET /racks/available
 * Query: { zone }
 */
export async function getAvailableRacks(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { zone } = req.query as { zone?: string };
    const query: Record<string, unknown> = { isAvailable: true };
    if (zone) query.zone = zone;
    const racks = await HHDRack.find(query).lean();
    const data = racks.map((r) => serializeRack(r));
    res.status(200).json(ResponseFormatter.success(data));
  } catch (error) {
    next(error);
  }
}

/**
 * GET /racks/:rackCode
 */
export async function getRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { rackCode } = req.params;
    const rack = await HHDRack.findOne({ rackCode }).lean();
    if (!rack) {
      return next(new AppError(`Rack not found with code ${rackCode}`, 404, 'NOT_FOUND'));
    }
    res.status(200).json(ResponseFormatter.success(serializeRack(rack)));
  } catch (error) {
    next(error);
  }
}
