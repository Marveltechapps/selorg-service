/**
 * App Store / Play Store review login.
 * The fixed OTP is accepted for one phone number only. Every other number
 * keeps the live SMS / WhatsApp / email provider path.
 */

export const APP_REVIEW_PHONE = '8667769670';
export const APP_REVIEW_OTP = '8667';

export const APP_REVIEW_ORDER_NUMBERS = [
  'REV-DEMO-0001',
  'REV-DEMO-0002',
  'REV-DEMO-0003',
  'REV-DEMO-0004',
] as const;

export type AppReviewOrderNumber = (typeof APP_REVIEW_ORDER_NUMBERS)[number];

/** Last 10 digits, same rule the workforce OTP path uses. */
export function normalizeReviewPhone(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  let phone = digits;
  if (digits.length === 12 && digits.startsWith('91')) phone = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) phone = digits.slice(1);
  else if (digits.length > 10) phone = digits.slice(-10);
  return phone;
}

export function isAppReviewPhone(raw: unknown): boolean {
  return normalizeReviewPhone(raw) === APP_REVIEW_PHONE;
}

export function isAppReviewOrderNumber(orderNumber: unknown): boolean {
  return APP_REVIEW_ORDER_NUMBERS.includes(String(orderNumber || '') as AppReviewOrderNumber);
}

export function isAppReviewEventPayload(payload: { isAppReviewDemo?: unknown; orderNumber?: unknown } | null | undefined): boolean {
  if (!payload) return false;
  if (payload.isAppReviewDemo === true) return true;
  return isAppReviewOrderNumber(payload.orderNumber);
}

/**
 * Fixed OTP for the review phone, otherwise null so the caller generates
 * and delivers a real code. Never returns the review OTP for any other number.
 */
export function fixedOtpForAppReviewPhone(raw: unknown): string | null {
  return isAppReviewPhone(raw) ? APP_REVIEW_OTP : null;
}

/** List/report clause. Missing flag on live documents stays in the live set. */
export function reviewVisibilityClause(viewerIsDemo: boolean): Record<string, unknown> {
  return viewerIsDemo ? { isAppReviewDemo: true } : { isAppReviewDemo: { $ne: true } };
}
