/**
 * App Store / Play Store review login.
 * Three dedicated numbers share one fixed OTP. Every other number keeps the
 * live SMS / WhatsApp / email provider path.
 *
 * HSD, Picker, and Rider each have their own number so the three apps can
 * stay signed in at the same time.
 */

export const APP_REVIEW_HHD_PHONE = '8667769670';
export const APP_REVIEW_PICKER_PHONE = '8667769601';
export const APP_REVIEW_RIDER_PHONE = '8667769602';
export const APP_REVIEW_OTP = '8667';

export const APP_REVIEW_PHONES = {
  hhd: APP_REVIEW_HHD_PHONE,
  picker: APP_REVIEW_PICKER_PHONE,
  rider: APP_REVIEW_RIDER_PHONE,
} as const;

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

export function isAppReviewHhdPhone(raw: unknown): boolean {
  return normalizeReviewPhone(raw) === APP_REVIEW_HHD_PHONE;
}

export function reviewWorkforceRoleForPhone(raw: unknown): 'picker' | 'rider' | null {
  const phone = normalizeReviewPhone(raw);
  if (phone === APP_REVIEW_PICKER_PHONE) return 'picker';
  if (phone === APP_REVIEW_RIDER_PHONE) return 'rider';
  return null;
}

export function isAppReviewWorkforcePhone(raw: unknown): boolean {
  return reviewWorkforceRoleForPhone(raw) != null;
}

export function isAppReviewPhone(raw: unknown): boolean {
  return isAppReviewHhdPhone(raw) || isAppReviewWorkforcePhone(raw);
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
 * Fixed OTP for one of the three review numbers, otherwise null so the caller
 * generates and delivers a real code.
 */
export function fixedOtpForAppReviewPhone(raw: unknown): string | null {
  return isAppReviewPhone(raw) ? APP_REVIEW_OTP : null;
}

export function phoneForWorkforceRole(role: 'picker' | 'rider'): string {
  return role === 'rider' ? APP_REVIEW_RIDER_PHONE : APP_REVIEW_PICKER_PHONE;
}

/** List/report clause. Missing flag on live documents stays in the live set. */
export function reviewVisibilityClause(viewerIsDemo: boolean): Record<string, unknown> {
  return viewerIsDemo ? { isAppReviewDemo: true } : { isAppReviewDemo: { $ne: true } };
}
