import fs from 'fs';
import os from 'os';
import path from 'path';
import multer from 'multer';
import type { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { logger } from '../utils/logger';

/**
 * Disk-backed Multer storage so large uploads do not exhaust Node heap.
 * Downstream services that expect `file.buffer` should call `ensureFileBuffer`
 * (or use `materializeUploadBuffers` middleware) — buffers are loaded on demand
 * and temp files are deleted after the response finishes.
 */

const TEMP_ROOT = path.join(os.tmpdir(), 'selorg-uploads');

function ensureTempRoot(): string {
  fs.mkdirSync(TEMP_ROOT, { recursive: true });
  return TEMP_ROOT;
}

export type DiskUploadOptions = {
  maxFileSizeBytes: number;
  maxFiles?: number;
  /** Multipart text field size (e.g. Base64 fallback). Defaults to min(fileSize, 12MB). */
  maxFieldSizeBytes?: number;
  fileFilter?: multer.Options['fileFilter'];
  /** Soft cap on simultaneous multipart handlers in this process (default 8). */
  maxConcurrent?: number;
};

let activeUploads = 0;

export function createDiskMulter(options: DiskUploadOptions) {
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, ensureTempRoot());
      } catch (err) {
        cb(err as Error, TEMP_ROOT);
      }
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').slice(0, 20);
      cb(null, `${Date.now()}-${randomUUID()}${ext}`);
    },
  });

  return multer({
    storage,
    limits: {
      fileSize: options.maxFileSizeBytes,
      files: options.maxFiles ?? 10,
      fieldSize: options.maxFieldSizeBytes ?? Math.min(options.maxFileSizeBytes, 12 * 1024 * 1024),
      fields: 20,
    },
    fileFilter: options.fileFilter,
  });
}

/** Load disk file into `file.buffer` for services that still expect memory buffers. */
export async function ensureFileBuffer(file: Express.Multer.File): Promise<Buffer> {
  if (file.buffer?.length) return file.buffer;
  if (file.path) {
    const buf = await fs.promises.readFile(file.path);
    (file as Express.Multer.File & { buffer: Buffer }).buffer = buf;
    return buf;
  }
  throw Object.assign(new Error('No file data'), { status: 400, code: 'NO_FILE' });
}

function collectReqFiles(req: Request): Express.Multer.File[] {
  const out: Express.Multer.File[] = [];
  if (req.file) out.push(req.file);
  if (Array.isArray(req.files)) {
    out.push(...req.files);
  } else if (req.files && typeof req.files === 'object') {
    for (const value of Object.values(req.files)) {
      if (Array.isArray(value)) out.push(...value);
      else if (value) out.push(value as Express.Multer.File);
    }
  }
  return out;
}

export async function cleanupUploadTemps(files: Express.Multer.File[]): Promise<void> {
  await Promise.all(
    files.map(async (file) => {
      if (!file?.path) return;
      try {
        await fs.promises.unlink(file.path);
      } catch {
        // already removed
      }
    }),
  );
}

/** After multer: materialize buffers so existing handlers keep working. */
export function materializeUploadBuffers(req: Request, _res: Response, next: NextFunction): void {
  void (async () => {
    try {
      const files = collectReqFiles(req);
      for (const file of files) {
        await ensureFileBuffer(file);
      }
      next();
    } catch (err) {
      next(err);
    }
  })();
}

/** Delete temp files when the response completes (success or failure). */
export function cleanupUploadTempsOnFinish(req: Request, res: Response, next: NextFunction): void {
  const files = () => collectReqFiles(req);
  const run = () => {
    void cleanupUploadTemps(files()).catch((err) => {
      logger.debug('[upload] temp cleanup failed', { error: (err as Error).message });
    });
  };
  res.on('finish', run);
  res.on('close', run);
  next();
}

/**
 * Bound concurrent multipart uploads per process to limit disk/CPU pressure.
 * Returns 429 when the soft cap is exceeded.
 */
export function limitConcurrentUploads(maxConcurrent = Number(process.env.UPLOAD_MAX_CONCURRENT) || 8) {
  const cap = Math.max(1, Math.min(64, maxConcurrent));
  return (req: Request, res: Response, next: NextFunction): void => {
    if (activeUploads >= cap) {
      res.status(429).json({
        success: false,
        error: { code: 'UPLOAD_BUSY', message: 'Too many concurrent uploads. Retry shortly.' },
      });
      return;
    }
    activeUploads += 1;
    const release = () => {
      activeUploads = Math.max(0, activeUploads - 1);
    };
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}

/** Best-effort purge of stale temp upload files older than maxAgeMs (default 1h). */
export async function purgeStaleUploadTemps(maxAgeMs = 60 * 60 * 1000): Promise<number> {
  let removed = 0;
  try {
    ensureTempRoot();
    const entries = await fs.promises.readdir(TEMP_ROOT);
    const cutoff = Date.now() - maxAgeMs;
    for (const name of entries) {
      const full = path.join(TEMP_ROOT, name);
      try {
        const st = await fs.promises.stat(full);
        if (st.isFile() && st.mtimeMs < cutoff) {
          await fs.promises.unlink(full);
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return removed;
}
