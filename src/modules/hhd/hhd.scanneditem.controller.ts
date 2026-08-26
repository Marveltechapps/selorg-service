import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { HHDScannedItem } from './hhd.models';

/**
 * POST /scanned-items
 * Body: { barcodeData, barcodeType, orderId, deviceId, metadata }
 */
export async function createScannedItem(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { barcodeData, barcodeType, orderId, deviceId, metadata } = req.body as {
      barcodeData?: string;
      barcodeType?: string;
      orderId?: string;
      deviceId?: string;
      metadata?: Record<string, unknown>;
    };

    if (!barcodeData) {
      return next(new AppError('Please provide barcodeData', 400, 'BAD_REQUEST'));
    }

    const scannedItem = await HHDScannedItem.create({
      barcodeData,
      barcodeType: barcodeType ?? 'other',
      orderId: orderId ?? undefined,
      userId: req.hhdUser?.id,
      deviceId: deviceId ?? undefined,
      metadata: metadata ?? {},
      scannedAt: new Date(),
    });

    res.status(201).json({ success: true, data: scannedItem });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /scanned-items
 * Query: { orderId, userId, deviceId, barcodeType, startDate, endDate, limit, page }
 */
export async function getScannedItems(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const {
      orderId,
      userId,
      deviceId,
      barcodeType,
      startDate,
      endDate,
      limit = '50',
      page = '1',
    } = req.query as Record<string, string | undefined>;

    const query: Record<string, unknown> = {};
    if (orderId) query.orderId = orderId;
    if (userId) query.userId = userId;
    if (deviceId) query.deviceId = deviceId;
    if (barcodeType) query.barcodeType = barcodeType;
    if (startDate || endDate) {
      query.scannedAt = {};
      if (startDate) (query.scannedAt as Record<string, Date>).$gte = new Date(startDate);
      if (endDate) (query.scannedAt as Record<string, Date>).$lte = new Date(endDate);
    }

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const skip = (pageNum - 1) * limitNum;

    const scannedItems = await HHDScannedItem.find(query)
      .sort({ scannedAt: -1 })
      .limit(limitNum)
      .skip(skip);
    const total = await HHDScannedItem.countDocuments(query);

    res.status(200).json({
      success: true,
      count: scannedItems.length,
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      data: scannedItems,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /scanned-items/:id
 */
export async function getScannedItem(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { id } = req.params;
    const scannedItem = await HHDScannedItem.findById(id);
    if (!scannedItem) {
      return next(new AppError(`Scanned item not found with id of ${id}`, 404, 'NOT_FOUND'));
    }
    res.status(200).json({ success: true, data: scannedItem });
  } catch (error) {
    next(error);
  }
}
