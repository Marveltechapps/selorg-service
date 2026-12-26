import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { uploadBufferToS3 } from '../../services/s3.service';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import {
  cleanupUploadTempsOnFinish,
  createDiskMulter,
  limitConcurrentUploads,
  materializeUploadBuffers,
} from '../../middleware/upload-disk';
import { brandBucketFallback } from '../../config/brand';
import { allowLocalUploadFallback, hasS3Credentials } from '../../config/s3-credentials';

const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

function sanitizeFileName(name?: string): string {
  return String(name || 'file')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
}

const pickerDiskUpload = createDiskMulter({
  maxFileSizeBytes: MAX_BYTES,
  maxFiles: 1,
  maxFieldSizeBytes: 12 * 1024 * 1024,
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const name = String(file.originalname || '').toLowerCase();
    const extOk = /\.(jpe?g|png|webp|heic|heif)$/i.test(name);
    // Android often sends empty or application/octet-stream for gallery picks.
    if (
      !mime ||
      mime === 'application/octet-stream' ||
      ALLOWED_MIME.has(mime) ||
      mime.startsWith('image/') ||
      extOk
    ) {
      cb(null, true);
      return;
    }
    const err = new Error('Invalid file type. Allowed: JPG, PNG, WEBP, HEIC') as Error & { status?: number };
    err.status = 400;
    cb(err);
  },
});

export const pickerUploadMiddleware = [
  limitConcurrentUploads(),
  cleanupUploadTempsOnFinish,
  pickerDiskUpload.single('file'),
  materializeUploadBuffers,
];

async function uploadLocal(buffer: Buffer, fileName: string, mimeType: string): Promise<{ url: string; fileName: string; mimeType: string; sizeBytes: number }> {
  const uploadsRoot = path.join(process.cwd(), 'uploads', 'picker');
  fs.mkdirSync(uploadsRoot, { recursive: true });
  const diskName = `${Date.now()}-${randomUUID().slice(0, 8)}-${sanitizeFileName(fileName)}`;
  fs.writeFileSync(path.join(uploadsRoot, diskName), buffer);
  const base = process.env.PUBLIC_BASE_URL || process.env.API_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3333}`;
  const url = `${String(base).replace(/\/$/, '')}/uploads/picker/${diskName}`;
  return { url, fileName, mimeType, sizeBytes: buffer.length };
}

/** Decode raw or data-URI base64 into a buffer + mime. */
export function parseBase64Image(raw: string): { buffer: Buffer; mimeType: string } {
  const input = String(raw || '').trim();
  if (!input) throw AppError.badRequest('base64 is required');

  const dataUri = input.match(/^data:([^;]+);base64,(.+)$/i);
  const mimeType = (dataUri?.[1] || 'image/jpeg').toLowerCase();
  const b64 = (dataUri?.[2] || input).replace(/\s/g, '');

  let buffer: Buffer;
  try {
    buffer = Buffer.from(b64, 'base64');
  } catch {
    throw AppError.badRequest('Invalid base64 image');
  }
  if (!buffer.length) throw AppError.badRequest('Invalid base64 image');
  if (buffer.length > MAX_BYTES) throw AppError.badRequest('Image too large (max 8 MB)');
  if (!ALLOWED_MIME.has(mimeType) && !mimeType.startsWith('image/')) {
    throw AppError.badRequest('Invalid file type. Allowed: JPG, PNG, WEBP, HEIC');
  }
  return { buffer, mimeType };
}

export async function uploadPickerBuffer(
  userId: string,
  buffer: Buffer,
  purpose: string,
  opts?: { fileName?: string; mimeType?: string },
): Promise<{ url: string; fileName?: string; mimeType?: string; sizeBytes?: number }> {
  if (!buffer?.length) throw AppError.badRequest('No file provided');

  const mimeType = opts?.mimeType || 'image/jpeg';
  const original = sanitizeFileName(opts?.fileName || `${purpose}.jpg`);
  const ext = path.extname(original) || '.jpg';
  const storedName = `${purpose}-${randomUUID()}${ext}`;
  const folder = `picker/${userId}/${purpose}`;
  const bucket = process.env.AWS_S3_BUCKET_PICKER_PROFILE || process.env.AWS_S3_BUCKET || brandBucketFallback('pickerProfile');

  if (hasS3Credentials()) {
    try {
      const url = await uploadBufferToS3(buffer, bucket, folder, storedName, mimeType);
      return { url, fileName: original, mimeType, sizeBytes: buffer.length };
    } catch (err) {
      if (!allowLocalUploadFallback()) throw err;
      logger.warn('[PickerUpload] S3 failed, using local fallback', { error: (err as Error).message });
    }
  }

  if (!allowLocalUploadFallback()) {
    throw AppError.badRequest('S3 upload is required for this brand in production');
  }
  return uploadLocal(buffer, original, mimeType);
}

export async function uploadPickerMultipart(
  userId: string,
  file: Express.Multer.File,
  purpose: string,
): Promise<{ url: string; fileName?: string; mimeType?: string; sizeBytes?: number }> {
  if (!file?.buffer?.length) throw AppError.badRequest('No file provided');
  return uploadPickerBuffer(userId, file.buffer, purpose, {
    fileName: file.originalname,
    mimeType: file.mimetype || 'image/jpeg',
  });
}

export async function uploadPickerBase64(
  userId: string,
  base64: string,
  purpose: string,
  opts?: { fileName?: string; mimeType?: string },
): Promise<{ url: string; fileName?: string; mimeType?: string; sizeBytes?: number; buffer: Buffer }> {
  const parsed = parseBase64Image(base64);
  const mimeType = opts?.mimeType || parsed.mimeType;
  const uploaded = await uploadPickerBuffer(userId, parsed.buffer, purpose, {
    fileName: opts?.fileName,
    mimeType,
  });
  return { ...uploaded, buffer: parsed.buffer };
}
