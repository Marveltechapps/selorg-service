import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { HHDBag } from './hhd.models';
import { BAG_STATUS } from './hhd.constants';

function parseBagQR(qrCode: string): { bagId: string; size?: string; code?: string } {
  const parts = qrCode.split('-');
  if (parts.length < 2) {
    throw new AppError(
      'Invalid bag QR code format. Expected: BAG-{number}-{size}-{code}',
      400,
      'BAD_REQUEST',
    );
  }
  const bagId = `${parts[0]}-${parts[1]}`;
  let size: string | undefined;
  let code: string | undefined;
  if (parts.length >= 3) size = parts[2];
  if (parts.length >= 4) code = parts.slice(3).join('-');
  return { bagId, size, code };
}

/**
 * POST /bags/scan
 * Body: { qrCode, orderId }
 */
export async function scanBag(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { qrCode, orderId } = req.body as { qrCode?: string; orderId?: string };
    const userId = req.hhdUser?.id;

    if (!qrCode || !orderId) {
      return next(new AppError('Please provide qrCode and orderId', 400, 'BAD_REQUEST'));
    }

    const { bagId, size } = parseBagQR(qrCode);

    const existingBag = await HHDBag.findOne({ bagId });
    if (existingBag) {
      return next(
        new AppError(
          `Bag ${bagId} has already been scanned for order ${existingBag.orderId}. Please scan a different bag.`,
          409,
          'CONFLICT',
        ),
      );
    }

    const bag = await HHDBag.create({
      bagId,
      orderId,
      userId,
      size,
      status: BAG_STATUS.SCANNED,
      scannedAt: new Date(),
    });

    res.status(201).json({ success: true, data: bag, message: 'Bag scanned successfully' });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /bags/:bagId
 * Body: { status, photoUrl }
 */
export async function updateBag(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { bagId } = req.params;
    const { status, photoUrl } = req.body as { status?: string; photoUrl?: string };
    const bag = await HHDBag.findOne({ bagId });
    if (!bag) {
      return next(new AppError(`Bag not found with id of ${bagId}`, 404, 'NOT_FOUND'));
    }
    if (status) bag.status = status as (typeof bag.status);
    if (photoUrl) bag.photoUrl = photoUrl;
    await bag.save();
    res.status(200).json({ success: true, data: bag });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /bags/:bagId
 */
export async function getBag(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { bagId } = req.params;
    const bag = await HHDBag.findOne({ bagId });
    if (!bag) {
      return next(new AppError(`Bag not found with id of ${bagId}`, 404, 'NOT_FOUND'));
    }
    res.status(200).json({ success: true, data: bag });
  } catch (error) {
    next(error);
  }
}
