/**
 * RID-03: delivery proof policy — photo + GPS within 200 m; delivery OTP is
 * generated for storage but not required or verified on completion.
 */
import fs from 'fs';
import path from 'path';

describe('RID-03 delivery OTP policy', () => {
  const orderServiceSrc = fs.readFileSync(
    path.join(__dirname, 'picker.order.service.ts'),
    'utf8',
  );
  const validationSrc = fs.readFileSync(
    path.join(__dirname, 'picker.rider.validation.ts'),
    'utf8',
  );

  it('documents that completeDelivery does not accept OTP as proof', () => {
    expect(orderServiceSrc).toMatch(/customer code is not shown in the customer app/i);
    expect(orderServiceSrc).toMatch(/not accepted in place of that proof/i);
    // Stale "OTP-verified completion endpoint" wording must stay gone.
    expect(orderServiceSrc).not.toMatch(/OTP-verified completion endpoint/);
  });

  it('sets otpVerified false on successful deliver path', () => {
    expect(orderServiceSrc).toMatch(/otpVerified:\s*false/);
  });

  it('requires photoId on completion (PHOTO_REQUIRED)', () => {
    expect(orderServiceSrc).toContain("PHOTO_REQUIRED");
    expect(orderServiceSrc).toContain('A proof photo is required');
  });

  it('keeps otp optional in the completion schema (not required)', () => {
    // completeOrderSchema allows otp but does not require it
    expect(validationSrc).toContain('otp: otpCode.optional()');
  });

  it('completeDelivery ignores input.otp in the live implementation', () => {
    const fnStart = orderServiceSrc.indexOf('export async function completeDelivery');
    expect(fnStart).toBeGreaterThan(-1);
    const slice = orderServiceSrc.slice(fnStart, fnStart + 4500);
    expect(slice).not.toMatch(/input\.otp/);
    expect(slice).toContain('assertRiderAtDeliveryDrop');
    expect(slice).toContain('photoId');
  });
});
