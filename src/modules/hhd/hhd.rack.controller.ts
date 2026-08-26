import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { HHDRack, HHDOrder, HHDCompletedOrder } from './hhd.models';
import { ORDER_STATUS } from './hhd.constants';

interface ParsedRackQR {
  rackIdentifier: string;
  slotNumber: number;
  riderName: string;
  rackCode: string;
}

function parseRackQR(qrCode: string): ParsedRackQR {
  const trimmed = qrCode.trim();
  const fullPattern = /^Rack-([A-Z0-9]+)-Slot(\d+)\s*\(([^)]+)\)$/i;
  const match = trimmed.match(fullPattern);
  if (!match) {
    throw new AppError(
      'Invalid rack QR code format. Expected format: Rack-{identifier}-Slot{number} ({rider name}). Example: Rack-D1-Slot3 (John Doe)',
      400,
      'BAD_REQUEST',
    );
  }
  const rackIdentifier = match[1].toUpperCase();
  const slotNumber = parseInt(match[2], 10);
  const riderName = match[3].trim();
  if (isNaN(slotNumber) || slotNumber < 1) {
    throw new AppError('Invalid slot number in QR code', 400, 'BAD_REQUEST');
  }
  if (!riderName || riderName.length === 0) {
    throw new AppError('Rider name is required in QR code format', 400, 'BAD_REQUEST');
  }
  const rackCode = `Rack-${rackIdentifier}-Slot${slotNumber}`;
  return { rackIdentifier, slotNumber, riderName, rackCode };
}

/**
 * POST /racks/scan
 * Body: { qrCode, orderId, riderId, pickTime }
 */
export async function scanRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { qrCode, orderId, riderId, pickTime } = req.body as {
      qrCode?: string;
      orderId?: string;
      riderId?: string;
      pickTime?: number;
    };

    if (!qrCode || !orderId) {
      return next(new AppError('Please provide qrCode and orderId', 400, 'BAD_REQUEST'));
    }

    const { rackIdentifier, slotNumber, riderName, rackCode: parsedRackCode } = parseRackQR(qrCode);

    let rack = await HHDRack.findOne({ rackIdentifier, slotNumber });
    if (!rack) {
      const zone = rackIdentifier.charAt(0);
      rack = await HHDRack.create({
        rackCode: parsedRackCode,
        rackIdentifier,
        slotNumber,
        location: `${rackIdentifier}-Slot${slotNumber}`,
        zone: `Zone ${zone}`,
        isAvailable: true,
      });
    }

    if (!rack.isAvailable) {
      return next(
        new AppError(
          `Rack ${parsedRackCode} is not available. Currently assigned to order ${rack.currentOrderId}`,
          400,
          'BAD_REQUEST',
        ),
      );
    }

    rack.isAvailable = false;
    rack.currentOrderId = orderId;
    rack.riderName = riderName;
    if (riderId) rack.riderId = riderId;
    rack.assignedAt = new Date();
    await rack.save();

    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User ID is required', 401, 'AUTH_REQUIRED'));
    }

    const order = await HHDOrder.findOne({ orderId, userId });

    if (order) {
      let calculatedPickTime = pickTime;
      if (!calculatedPickTime && order.startedAt) {
        const startTime = new Date(order.startedAt).getTime();
        const completedTime = Date.now();
        calculatedPickTime = Math.round((completedTime - startTime) / 60000);
      } else if (!calculatedPickTime && order.pickTime) {
        calculatedPickTime = order.pickTime;
      }

      order.status = ORDER_STATUS.COMPLETED;
      order.completedAt = new Date();
      order.rackLocation = parsedRackCode;
      order.riderName = riderName;
      if (riderId) order.riderId = riderId;
      if (calculatedPickTime) order.pickTime = calculatedPickTime;
      await order.save();

      const completedOrderData = {
        orderId: order.orderId,
        userId: order.userId,
        zone: order.zone,
        status: ORDER_STATUS.COMPLETED,
        itemCount: order.itemCount,
        targetTime: order.targetTime,
        pickTime: calculatedPickTime ?? order.pickTime,
        bagId: order.bagId,
        rackLocation: parsedRackCode,
        riderName,
        riderId: riderId ?? order.riderId,
        startedAt: order.startedAt,
        completedAt: new Date(),
        rackAssignedAt: new Date(),
      };

      const existingCompletedOrder = await HHDCompletedOrder.findOne({ orderId });
      if (!existingCompletedOrder) {
        await HHDCompletedOrder.create(completedOrderData);
      }
      await HHDOrder.deleteOne({ orderId, userId });
    }

    res.status(200).json({
      success: true,
      data: rack,
      message: 'Rack scanned and assigned successfully. Order moved to Completed Orders.',
    });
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
    const racks = await HHDRack.find(query);
    res.status(200).json({ success: true, count: racks.length, data: racks });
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
    const rack = await HHDRack.findOne({ rackCode });
    if (!rack) {
      return next(new AppError(`Rack not found with code ${rackCode}`, 404, 'NOT_FOUND'));
    }
    res.status(200).json({ success: true, data: rack });
  } catch (error) {
    next(error);
  }
}
