import { randomInt } from 'crypto';
import bwipjs from 'bwip-js';
import { AppError } from '../../utils/AppError';
import { Product } from './products.model';

/**
 * In-store UPC-A. GS1 number system 4 is reserved for local use, so generated
 * codes do not imitate a manufacturer UPC. The last digit is the GS1 check digit.
 */

export function gs1CheckDigit(body: string): number {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    const fromRight = body.length - i;
    sum += Number(body[i]) * (fromRight % 2 === 1 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

export function upcACheckDigit(body11: string): number {
  return gs1CheckDigit(body11);
}

export function isValidUpcA(value: string): boolean {
  return /^\d{12}$/.test(value) && Number(value[11]) === gs1CheckDigit(value.slice(0, 11));
}

export function isValidEan13(value: string): boolean {
  return /^\d{13}$/.test(value) && Number(value[12]) === gs1CheckDigit(value.slice(0, 12));
}

export function isValidEan8(value: string): boolean {
  return /^\d{8}$/.test(value) && Number(value[7]) === gs1CheckDigit(value.slice(0, 7));
}

export type BarcodeSymbology = 'upca' | 'ean13' | 'ean8' | 'code128';

export function barcodeSymbology(value: string): BarcodeSymbology {
  if (isValidUpcA(value)) return 'upca';
  if (isValidEan13(value)) return 'ean13';
  if (isValidEan8(value)) return 'ean8';
  return 'code128';
}

/** Random in-store UPC-A. Not derived from the SKU and not a fixed sample value. */
export function generateInStoreUpcA(): string {
  let body = '4';
  for (let i = 0; i < 10; i += 1) body += String(randomInt(0, 10));
  return `${body}${gs1CheckDigit(body)}`;
}

export function renderBarcodeSvg(value: string): string {
  return bwipjs.toSVG({
    bcid: barcodeSymbology(value),
    text: value,
    scale: 4,
    height: 20,
    includetext: true,
    textxalign: 'center',
    backgroundcolor: 'FFFFFF',
    barcolor: '000000',
    paddingwidth: 10,
    paddingheight: 6,
  });
}

export function assertScannable(value: string): void {
  let svg = '';
  try {
    svg = renderBarcodeSvg(value);
  } catch (err) {
    throw AppError.badRequest(`Barcode "${value}" cannot be encoded`, { cause: (err as Error).message });
  }
  if (!svg.includes('<svg')) {
    throw AppError.badRequest(`Barcode "${value}" cannot be encoded`);
  }
}

/**
 * Keep a provided UPC/EAN exactly when its check digit is already valid.
 * An 11-digit UPC or 7-digit EAN-8 gets only the missing GS1 check digit.
 * Any other printable value is stored as Code 128 so the saved text is what scans.
 */
export function canonicalizeBarcode(raw: string): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact) throw AppError.badRequest('Barcode is empty');

  if (/^\d{11}$/.test(compact)) {
    const code = `${compact}${gs1CheckDigit(compact)}`;
    assertScannable(code);
    return code;
  }
  if (/^\d{12}$/.test(compact)) {
    if (!isValidUpcA(compact)) throw AppError.badRequest('UPC-A check digit is invalid');
    assertScannable(compact);
    return compact;
  }
  if (/^\d{13}$/.test(compact)) {
    if (compact.startsWith('0') && isValidUpcA(compact.slice(1))) {
      const upc = compact.slice(1);
      assertScannable(upc);
      return upc;
    }
    if (!isValidEan13(compact)) throw AppError.badRequest('EAN-13 check digit is invalid');
    assertScannable(compact);
    return compact;
  }
  if (/^\d{7}$/.test(compact)) {
    const code = `${compact}${gs1CheckDigit(compact)}`;
    assertScannable(code);
    return code;
  }
  if (/^\d{8}$/.test(compact)) {
    if (!isValidEan8(compact)) throw AppError.badRequest('EAN-8 check digit is invalid');
    assertScannable(compact);
    return compact;
  }
  if (!/^[\x20-\x7E]{1,80}$/.test(compact)) {
    throw AppError.badRequest('Barcode must be a UPC, EAN, or a printable code up to 80 characters');
  }
  assertScannable(compact);
  return compact;
}

export async function allocateUniqueUpcA(isTaken: (code: string) => Promise<boolean>): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = generateInStoreUpcA();
    assertScannable(code);
    if (!(await isTaken(code))) return code;
  }
  throw AppError.conflict('Could not allocate a unique barcode');
}

export function isDuplicateBarcodeError(err: unknown): boolean {
  const candidate = err as { code?: number; keyPattern?: Record<string, unknown>; keyValue?: Record<string, unknown> };
  if (candidate?.code !== 11000) return false;
  return Boolean(candidate.keyPattern?.upcEan || (candidate.keyValue && Object.prototype.hasOwnProperty.call(candidate.keyValue, 'upcEan')));
}

export async function barcodeTaken(code: string, exceptId?: unknown): Promise<boolean> {
  const filter: Record<string, unknown> = { upcEan: code };
  if (exceptId) filter._id = { $ne: exceptId };
  return Boolean(await Product.exists(filter));
}

function clearBarcodeAliases(fields: Record<string, unknown>): string {
  const raw = String(fields.primaryUpcEan ?? fields.upcEan ?? fields.barcode ?? '').trim();
  delete fields.primaryUpcEan;
  delete fields.barcode;
  delete fields.upcEan;
  return raw;
}

/** Drop barcode fields when the product already has one so edits cannot replace it. */
export async function applyBarcodeOnUpdate(
  fields: Record<string, unknown>,
  existingUpc: string | null | undefined,
  exceptId?: unknown,
): Promise<void> {
  const existing = String(existingUpc ?? '').trim();
  if (existing) {
    clearBarcodeAliases(fields);
    return;
  }
  const raw = clearBarcodeAliases(fields);
  if (!raw) return;
  const code = canonicalizeBarcode(raw);
  if (await barcodeTaken(code, exceptId)) {
    throw AppError.conflict(`Barcode ${code} is already used by another product`);
  }
  fields.upcEan = code;
}

/**
 * Create a product with a stored barcode. A provided code is kept when it is unique.
 * A missing code is replaced with a new in-store UPC-A. A concurrent duplicate retries
 * with a new code; a caller-supplied duplicate is rejected.
 */
export async function insertProductWithBarcode<T>(
  fields: Record<string, unknown>,
  insert: (fields: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const raw = clearBarcodeAliases(fields);
  if (raw) {
    const code = canonicalizeBarcode(raw);
    if (await barcodeTaken(code)) {
      throw AppError.conflict(`Barcode ${code} is already used by another product`);
    }
    fields.upcEan = code;
    try {
      return await insert(fields);
    } catch (err) {
      if (isDuplicateBarcodeError(err)) {
        throw AppError.conflict(`Barcode ${code} is already used by another product`);
      }
      throw err;
    }
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const code = await allocateUniqueUpcA((candidate) => barcodeTaken(candidate));
    fields.upcEan = code;
    try {
      return await insert(fields);
    } catch (err) {
      if (!isDuplicateBarcodeError(err)) throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : AppError.conflict('Could not allocate a unique barcode');
}

/** The barcode persisted on the product. Empty when none has been stored. */
export function productBarcode(product: { upcEan?: string | null }): string {
  return String(product.upcEan ?? '').trim();
}

export function presentProduct<T extends { upcEan?: string | null }>(product: T) {
  const barcode = productBarcode(product);
  const loc = (product as { pickLocation?: { aisle?: string; rack?: string; shelf?: string; bin?: string } }).pickLocation;
  return {
    ...product,
    barcode,
    primaryUpcEan: barcode,
    aisle: loc?.aisle ?? '',
    rack: loc?.rack ?? '',
    shelf: loc?.shelf ?? '',
    bin: loc?.bin ?? '',
  };
}
