/**
 * AUD-04: product image magic-byte detection.
 */
import { detectImageMagic } from './imageMagic';

describe('AUD-04 image magic bytes', () => {
  it('accepts JPEG / PNG / WebP signatures', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const webp = Buffer.from('RIFF....WEBP', 'ascii');
    webp[4] = 0;
    webp[5] = 0;
    webp[6] = 0;
    webp[7] = 0;

    expect(detectImageMagic(jpeg)).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
    expect(detectImageMagic(png)).toEqual({ mime: 'image/png', ext: 'png' });
    expect(detectImageMagic(webp)).toEqual({ mime: 'image/webp', ext: 'webp' });
  });

  it('rejects HTML, SVG and MIME-spoofed garbage', () => {
    expect(detectImageMagic(Buffer.from('<!DOCTYPE html><html></html>'))).toBeNull();
    expect(detectImageMagic(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(detectImageMagic(Buffer.from('not-an-image-but-named.jpg'))).toBeNull();
    expect(detectImageMagic(Buffer.alloc(0))).toBeNull();
  });
});
