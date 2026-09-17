import { createWorker, type Worker } from 'tesseract.js';
import { logger } from '../../utils/logger';

export type KycOcrDocType = 'aadhaar' | 'pan';

let workerPromise: Promise<Worker> | null = null;

async function getWorker(): Promise<Worker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await createWorker('eng');
      return worker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/** Prefer 12 consecutive digits that look like Aadhaar (not starting with 0/1). */
export function extractAadhaar(text: string): string | null {
  const compact = text.replace(/[^\d\s]/g, ' ');
  const spaced = compact.match(/\b([2-9]\d{3})\s*(\d{4})\s*(\d{4})\b/);
  if (spaced) return `${spaced[1]}${spaced[2]}${spaced[3]}`;
  const digits = text.replace(/\D/g, '');
  const m = digits.match(/[2-9]\d{11}/);
  return m ? m[0] : null;
}

/** PAN: 5 letters + 4 digits + 1 letter. */
export function extractPan(text: string): string | null {
  const upper = text.toUpperCase().replace(/[^A-Z0-9\s]/g, ' ');
  const m = upper.match(/\b([A-Z]{5}[0-9]{4}[A-Z])\b/);
  return m ? m[1] : null;
}

export async function ocrKycNumber(
  image: Buffer | string,
  docType: KycOcrDocType,
): Promise<{ number: string | null; rawText: string }> {
  const timeoutMs = Math.max(2000, Math.min(20000, parseInt(process.env.PICKER_OCR_TIMEOUT_MS || '8000', 10)));

  try {
    const worker = await Promise.race([
      getWorker(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('OCR worker init timeout')), timeoutMs);
      }),
    ]);

    const result = await Promise.race([
      worker.recognize(image),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('OCR recognize timeout')), timeoutMs);
      }),
    ]);

    const rawText = String(result.data?.text || '');
    const number = docType === 'aadhaar' ? extractAadhaar(rawText) : extractPan(rawText);
    return { number, rawText };
  } catch (err) {
    // tesseract.js can emit fatal worker errors for corrupt/odd JPEGs — never let that
    // bubble into an uncaughtException that kills the API process mid-upload.
    logger.warn('[PickerOCR] recognition failed', { error: (err as Error).message, docType });
    return { number: null, rawText: '' };
  }
}
