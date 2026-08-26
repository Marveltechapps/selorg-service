import { Request, Response, NextFunction } from 'express';
import path from 'path';
import { AppError } from '../../utils/AppError';
import { HHDPhoto } from './hhd.models';

/**
 * Derive a publicly accessible URL for an uploaded file.
 * If a dedicated fileUpload service exists in the new backend, replace this stub.
 */
function getFileUrl(filename: string): string {
  const baseUrl = process.env.FILE_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
  return `${baseUrl}/uploads/${filename}`;
}

/**
 * POST /photos
 * Body (multipart): orderId, bagId + photo file
 */
export async function uploadPhoto(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    const { orderId, bagId } = req.body as { orderId?: string; bagId?: string };

    if (!orderId || !bagId) {
      return next(new AppError('Please provide orderId and bagId', 400, 'BAD_REQUEST'));
    }
    if (!req.file) {
      return next(new AppError('Please upload a photo', 400, 'BAD_REQUEST'));
    }

    const photoUrl = getFileUrl(req.file.filename);
    const photo = await HHDPhoto.create({
      orderId,
      bagId,
      userId,
      photoUrl,
      photoKey: req.file.filename,
    });

    res.status(201).json({ success: true, data: photo });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /photos/order/:orderId/bag/:bagId
 */
export async function getPhoto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId, bagId } = req.params;
    const photo = await HHDPhoto.findOne({ orderId, bagId });
    if (!photo) {
      return next(new AppError('Photo not found', 404, 'NOT_FOUND'));
    }
    res.status(200).json({ success: true, data: photo });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /photos/:photoId/verify
 */
export async function verifyPhoto(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { photoId } = req.params;
    const photo = await HHDPhoto.findById(photoId);
    if (!photo) {
      return next(new AppError(`Photo not found with id of ${photoId}`, 404, 'NOT_FOUND'));
    }
    photo.verified = true;
    photo.verifiedAt = new Date();
    await photo.save();
    res.status(200).json({ success: true, data: photo });
  } catch (error) {
    next(error);
  }
}
