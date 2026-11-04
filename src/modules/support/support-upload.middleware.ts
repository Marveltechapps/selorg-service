import multer from 'multer';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';
import {
  cleanupUploadTempsOnFinish,
  createDiskMulter,
  limitConcurrentUploads,
  materializeUploadBuffers,
} from '../../middleware/upload-disk';

/** Multer middleware for Help & Support attachments. Max 5 MB; JPG, JPEG, PNG, PDF only. */

const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'application/pdf']);
const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.pdf']);

function fileFilter(_req: Request, file: Express.Multer.File, cb: multer.FileFilterCallback): void {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = String(file.mimetype || '').toLowerCase();
  if (ALLOWED_MIME.has(mime) || ALLOWED_EXT.has(ext)) {
    cb(null, true);
    return;
  }
  const err = new Error('Invalid file type. Allowed: JPG, JPEG, PNG, PDF') as Error & { status?: number; code?: string };
  err.status = 400;
  err.code = 'INVALID_FILE_TYPE';
  cb(err);
}

const upload = createDiskMulter({
  maxFileSizeBytes: MAX_BYTES,
  maxFiles: 5,
  fileFilter,
});

const fieldsUpload = upload.fields([
  { name: 'attachment', maxCount: 1 },
  { name: 'attachments', maxCount: 5 },
]);

/** Accept `attachment` (single) and/or `attachments` (array). Disk-backed + cleanup. */
export const supportAttachmentUpload = [
  limitConcurrentUploads(),
  cleanupUploadTempsOnFinish,
  fieldsUpload,
  materializeUploadBuffers,
];

export function supportUploadErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (!err) {
    next();
    return;
  }
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ success: false, error: 'File too large. Maximum size is 5 MB.' });
      return;
    }
    res.status(400).json({ success: false, error: err.message });
    return;
  }
  const typed = err as { code?: string; status?: number; message?: string };
  if (typed.code === 'INVALID_FILE_TYPE' || typed.status === 400) {
    res.status(400).json({ success: false, error: typed.message });
    return;
  }
  next(err);
}
