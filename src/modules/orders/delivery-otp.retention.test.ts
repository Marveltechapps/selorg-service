/**
 * AUD-09 remainder: deliveryOtp is intentionally retained.
 * RID-03 live completion ignores OTP; generation remains for storage / e2e / legacy.
 */
import fs from 'fs';
import path from 'path';

describe('AUD-09 deliveryOtp retention decision', () => {
  const fulfillmentSrc = fs.readFileSync(path.join(__dirname, 'fulfillment.service.ts'), 'utf8');
  const orderServiceSrc = fs.readFileSync(
    path.join(__dirname, '../picker/picker.order.service.ts'),
    'utf8',
  );
  const pickerServiceSrc = fs.readFileSync(path.join(__dirname, '../picker/picker.service.ts'), 'utf8');

  it('still generates deliveryOtp on fulfillment confirm/handover', () => {
    expect(fulfillmentSrc).toMatch(/function generateDeliveryOtp/);
    expect(fulfillmentSrc).toMatch(/deliveryOtp/);
    expect(fulfillmentSrc).toMatch(/RID-03|AUD-09/);
  });

  it('live completeDelivery does not verify deliveryOtp', () => {
    const start = orderServiceSrc.indexOf('export async function completeDelivery');
    expect(start).toBeGreaterThan(-1);
    const slice = orderServiceSrc.slice(start, start + 4500);
    expect(slice).not.toMatch(/deliveryOtp/);
    expect(slice).toMatch(/otpVerified:\s*false/);
  });

  it('legacy completeRiderOrder is not routed (dead OTP verify path)', () => {
    // Only defined in picker.service.ts — no route imports it.
    expect(pickerServiceSrc).toMatch(/export async function completeRiderOrder/);
    const routesDir = path.join(__dirname, '../picker');
    const routeFiles = fs.readdirSync(routesDir).filter((f) => f.includes('route'));
    for (const f of routeFiles) {
      const src = fs.readFileSync(path.join(routesDir, f), 'utf8');
      expect(src).not.toMatch(/completeRiderOrder/);
    }
  });
});
