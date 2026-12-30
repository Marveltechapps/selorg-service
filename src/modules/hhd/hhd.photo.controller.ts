import { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { HHDPhoto, HHDOrder, HHDBag } from './hhd.models';
import { ORDER_STATUS, BAG_STATUS, USER_ROLE } from './hhd.constants';
import { assertOrderLinesResolved, assertOrderTransition, resolvePhotoBagId } from './hhd.order-state';
import { readIdempotencyKey, withHhdIdempotency } from './hhd.idempotency';
import { alignHhdOrderId, findHhdOrderByRef } from './hhd.claim';

function getUploadDir(): string {
  return process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
}

export function getFileUrl(filename: string): string {
  const baseUrl = process.env.FILE_BASE_URL || process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
  return `${baseUrl}/uploads/${filename}`;
}

function ensureUploadDir(): void {
  const dir = getUploadDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

type ImageKind = 'jpg' | 'png' | 'webp' | 'heic';

/** Extension comes from the file signature, never the client name or MIME type. */
function imageKind(buffer: Buffer): ImageKind | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'webp';
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12).toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis'].includes(brand)) return 'heic';
  }
  return null;
}

function extensionFor(kind: ImageKind): string {
  if (kind === 'jpg') return '.jpg';
  if (kind === 'png') return '.png';
  if (kind === 'webp') return '.webp';
  return '.heic';
}

function parseDataUrl(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUrlMatch = trimmed.match(/^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  const b64 = (dataUrlMatch ? dataUrlMatch[2] : trimmed).replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64.slice(0, 80)) || b64.length < 32) {
    throw new AppError('Invalid image dataUrl / base64 payload', 400, 'UNSUPPORTED_MEDIA_TYPE');
  }
  return Buffer.from(b64, 'base64');
}

function assertImageBytes(buffer: Buffer): ImageKind {
  if (buffer.length > 10 * 1024 * 1024) {
    throw new AppError('Photo exceeds 10 MB limit', 413, 'PAYLOAD_TOO_LARGE');
  }
  const kind = imageKind(buffer);
  if (!kind) {
    throw new AppError('Only JPEG, PNG, WEBP, or HEIC photos are allowed', 400, 'UNSUPPORTED_MEDIA_TYPE');
  }
  return kind;
}

/**
 * POST /photos
 * Accepts multipart file OR JSON { orderId, bagId, dataUrl|base64 }.
 * Returns { id, url, verified } only.
 */
export async function uploadPhoto(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User not authenticated', 401, 'AUTH_REQUIRED'));
    }

    const body = req.body as {
      orderId?: string;
      bagId?: string;
      dataUrl?: string;
      base64?: string;
    };
    const orderId = body.orderId?.trim();
    if (!orderId) {
      return next(new AppError('Please provide orderId', 400, 'VALIDATION_ERROR'));
    }

    const idempotencyKey = readIdempotencyKey(req);
    const result = await withHhdIdempotency(
      userId,
      'photos.upload',
      idempotencyKey,
      async () => {
        const found = await findHhdOrderByRef(orderId);
        if (!found) {
          throw new AppError(`Order not found with id of ${orderId}`, 404, 'ORDER_NOT_FOUND');
        }
        if (!found.userId || String(found.userId) !== String(userId)) {
          throw new AppError('Order belongs to another operator', 403, 'ACCESS_DENIED');
        }
        const order = await alignHhdOrderId(found);
        const ticketId = String(order.orderId);
        const bagId = resolvePhotoBagId(body.bagId, order.bagId, ticketId);

        const raw = body.dataUrl || body.base64;
        const buffer = req.file?.buffer?.length ? req.file.buffer : raw ? parseDataUrl(raw) : null;
        if (!buffer) {
          throw new AppError('Please upload a photo or provide dataUrl/base64', 400, 'PHOTO_REQUIRED');
        }
        const kind = assertImageBytes(buffer);
        ensureUploadDir();
        const filename = `hhd-${Date.now()}-${Math.round(Math.random() * 1e9)}${extensionFor(kind)}`;
        const filePath = path.join(getUploadDir(), filename);
        fs.writeFileSync(filePath, buffer);
        const photoUrl = getFileUrl(filename);

        let photo;
        try {
          photo = await HHDPhoto.create({
            orderId: ticketId,
            bagId,
            userId,
            photoUrl,
            photoKey: filename,
            verified: true,
            verifiedAt: new Date(),
          });
        } catch (err) {
          fs.unlinkSync(filePath);
          throw err;
        }

        await HHDBag.updateOne(
          { bagId, orderId: ticketId },
          { $set: { photoUrl, status: BAG_STATUS.PHOTO_TAKEN } },
        ).catch(() => {});

        return {
          body: {
            id: String(photo._id),
            url: photoUrl,
            verified: true,
          },
          statusCode: 201,
        };
      },
    );

    res.status(result.statusCode).json(ResponseFormatter.success(result.body));
  } catch (error) {
    next(error);
  }
}

/**
 * GET /photos/order/:orderId/bag/:bagId
 */
export async function getPhoto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User not authenticated', 401, 'AUTH_REQUIRED'));
    }

    const { orderId, bagId } = req.params;
    const photo = await HHDPhoto.findOne({ orderId, bagId });
    if (!photo) {
      return next(new AppError('Photo not found', 404, 'NOT_FOUND'));
    }
    if (String(photo.userId) !== String(userId)) {
      return next(new AppError('Photo belongs to another operator', 403, 'ACCESS_DENIED'));
    }

    res.status(200).json(
      ResponseFormatter.success({
        id: String(photo._id),
        url: photo.photoUrl,
        verified: photo.verified,
        orderId: photo.orderId,
        bagId: photo.bagId,
        verifiedAt: photo.verifiedAt ?? null,
        createdAt: photo.createdAt,
      }),
    );
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /photos/:photoId/verify
 * Ownership: photo.userId === caller. Returns { verified: true, id, url }.
 */
export async function verifyPhoto(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User not authenticated', 401, 'AUTH_REQUIRED'));
    }

    const { photoId } = req.params;
    const photo = await HHDPhoto.findById(photoId);
    if (!photo) {
      return next(new AppError(`Photo not found with id of ${photoId}`, 404, 'NOT_FOUND'));
    }
    const isOwner = String(photo.userId) === String(userId);
    const role = String(req.hhdUser?.role || '');
    const isSupervisor = role === USER_ROLE.SUPERVISOR || role === USER_ROLE.ADMIN;
    if (!isOwner && !isSupervisor) {
      return next(new AppError('Photo belongs to another operator', 403, 'ACCESS_DENIED'));
    }
    if (!photo.verified) {
      if (!isSupervisor) {
        return next(new AppError('A supervisor must verify this photo', 403, 'ACCESS_DENIED'));
      }
      photo.verified = true;
      photo.verifiedAt = new Date();
      await photo.save();
    }

    const order = await HHDOrder.findOne({ orderId: photo.orderId, userId });
    if (
      order &&
      (order.status === ORDER_STATUS.PICKING || order.status === ORDER_STATUS.BAG_SCANNED)
    ) {
      try {
        await assertOrderLinesResolved(String(photo.orderId));
        assertOrderTransition(order.status, ORDER_STATUS.PHOTO_VERIFIED);
        order.status = ORDER_STATUS.PHOTO_VERIFIED;
        await order.save();
      } catch {
        // Lines may still be open, or the order is already past photo_verified.
      }
    }

    res.status(200).json(
      ResponseFormatter.success({
        verified: true,
        id: String(photo._id),
        url: photo.photoUrl,
      }),
    );
  } catch (error) {
    next(error);
  }
}
