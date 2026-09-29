import bwipjs from 'bwip-js';
import { PNG } from 'pngjs';
import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
} from '@zxing/library';
import { Product } from './products.model';
import {
  allocateUniqueUpcA,
  applyBarcodeOnUpdate,
  canonicalizeBarcode,
  generateInStoreUpcA,
  insertProductWithBarcode,
  isValidUpcA,
  presentProduct,
  productBarcode,
  renderBarcodeSvg,
} from './products.barcode';

jest.mock('./products.model', () => ({
  Product: {
    exists: jest.fn(),
  },
}));

const exists = Product.exists as jest.Mock;

beforeEach(() => {
  exists.mockReset();
  exists.mockResolvedValue(null);
});

describe('product barcodes', () => {
  it('keeps a valid UPC-A exactly', () => {
    expect(canonicalizeBarcode('036000291452')).toBe('036000291452');
    expect(productBarcode({ upcEan: '036000291452' })).toBe('036000291452');
  });

  it('turns an EAN-13 with a leading zero into the same UPC-A', () => {
    expect(canonicalizeBarcode('0036000291452')).toBe('036000291452');
  });

  it('rejects a UPC-A with a bad check digit', () => {
    expect(() => canonicalizeBarcode('036000291450')).toThrow(/check digit/i);
  });

  it('stores a non-numeric code as itself', () => {
    expect(canonicalizeBarcode('SEL-2214')).toBe('SEL-2214');
  });

  it('generates distinct in-store UPC-A values', () => {
    const codes = new Set(Array.from({ length: 25 }, () => generateInStoreUpcA()));
    expect(codes.size).toBe(25);
    for (const code of codes) {
      expect(isValidUpcA(code)).toBe(true);
      expect(code.startsWith('4')).toBe(true);
    }
  });

  it('allocates a code that is not already taken', async () => {
    const reserved = generateInStoreUpcA();
    const code = await allocateUniqueUpcA(async (candidate) => candidate === reserved);
    expect(code).not.toBe(reserved);
    expect(isValidUpcA(code)).toBe(true);
  });

  it('saves a generated barcode on create and leaves aliases off the document', async () => {
    const insert = jest.fn(async (fields: Record<string, unknown>) => fields);
    const saved = await insertProductWithBarcode({ sku: 'SKU-9', name: 'Tomato', primaryUpcEan: '' }, insert);
    expect(isValidUpcA(String(saved.upcEan))).toBe(true);
    expect(String(saved.upcEan).startsWith('4')).toBe(true);
    expect(saved.primaryUpcEan).toBeUndefined();
    expect(saved.barcode).toBeUndefined();
  });

  it('keeps a provided barcode on create', async () => {
    const insert = jest.fn(async (fields: Record<string, unknown>) => fields);
    const saved = await insertProductWithBarcode({ sku: 'SKU-1', primaryUpcEan: '036000291452' }, insert);
    expect(saved.upcEan).toBe('036000291452');
  });

  it('rejects a duplicate provided barcode', async () => {
    exists.mockResolvedValue({ _id: 'other' });
    const insert = jest.fn();
    await expect(
      insertProductWithBarcode({ primaryUpcEan: '036000291452' }, insert),
    ).rejects.toThrow(/already used/);
    expect(insert).not.toHaveBeenCalled();
  });

  it('retries when a generated barcode collides at insert time', async () => {
    let calls = 0;
    const insert = jest.fn(async (fields: Record<string, unknown>) => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('E11000 duplicate key') as Error & { code: number; keyPattern: Record<string, number> };
        err.code = 11000;
        err.keyPattern = { upcEan: 1 };
        throw err;
      }
      return fields;
    });
    const saved = await insertProductWithBarcode({ name: 'Tomato' }, insert);
    expect(insert).toHaveBeenCalledTimes(2);
    expect(isValidUpcA(String(saved.upcEan))).toBe(true);
  });

  it('assigns a different barcode to each new product', async () => {
    const taken = new Set<string>();
    exists.mockImplementation(async (filter: { upcEan?: string }) => (
      filter.upcEan && taken.has(filter.upcEan) ? { _id: 'taken' } : null
    ));
    const insert = jest.fn(async (fields: Record<string, unknown>) => {
      taken.add(String(fields.upcEan));
      return fields;
    });
    const first = await insertProductWithBarcode({ name: 'A' }, insert);
    const second = await insertProductWithBarcode({ name: 'B' }, insert);
    expect(first.upcEan).not.toBe(second.upcEan);
    expect(taken.size).toBe(2);
  });

  it('does not overwrite a stored barcode on edit', async () => {
    const body: Record<string, unknown> = { status: 'active', name: 'Renamed', primaryUpcEan: '012345678905' };
    await applyBarcodeOnUpdate(body, '036000291452', 'abc');
    expect(body).toEqual({ status: 'active', name: 'Renamed' });
    expect(exists).not.toHaveBeenCalled();
  });

  it('does not invent a barcode when presenting a product that has none', () => {
    const presented = presentProduct({ sku: 'SKU-1', upcEan: '  ', _id: 'abc' });
    expect(presented.barcode).toBe('');
    expect(presented.primaryUpcEan).toBe('');
  });

  it('returns the stored barcode on the product payload', () => {
    const presented = presentProduct({ sku: 'SKU-1', upcEan: '036000291452', _id: 'abc' });
    expect(presented.barcode).toBe('036000291452');
    expect(presented.primaryUpcEan).toBe('036000291452');
  });

  it('renders an SVG for the stored barcode', () => {
    const svg = renderBarcodeSvg('036000291452');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('<path');
  });
});

describe('scannable UPC-A', () => {
  it('decodes a generated barcode back to the same digits', async () => {
    const code = generateInStoreUpcA();
    const png = await bwipjs.toBuffer({
      bcid: 'upca',
      text: code,
      scale: 4,
      height: 20,
      includetext: true,
      paddingwidth: 10,
      paddingheight: 6,
      backgroundcolor: 'FFFFFF',
      barcolor: '000000',
    });
    const image = PNG.sync.read(png);
    const pixels = new Int32Array(image.width * image.height);
    for (let i = 0; i < pixels.length; i += 1) {
      const offset = i * 4;
      const srcA = (image.data[offset + 3] ?? 255) / 255;
      const r = Math.round((image.data[offset] ?? 0) * srcA + 255 * (1 - srcA));
      const g = Math.round((image.data[offset + 1] ?? 0) * srcA + 255 * (1 - srcA));
      const b = Math.round((image.data[offset + 2] ?? 0) * srcA + 255 * (1 - srcA));
      pixels[i] = (0xff << 24) | (r << 16) | (g << 8) | b;
    }
    const reader = new MultiFormatReader();
    const hints = new Map();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.UPC_A, BarcodeFormat.EAN_13]);
    hints.set(DecodeHintType.TRY_HARDER, true);
    reader.setHints(hints);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let text = '';
    try {
      text = reader.decode(
        new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(pixels, image.width, image.height))),
      ).getText();
    } finally {
      warn.mockRestore();
    }
    expect(text === code || text === `0${code}`).toBe(true);
  });
});
