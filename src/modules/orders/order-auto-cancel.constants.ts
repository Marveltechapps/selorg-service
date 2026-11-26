/** System auto-cancel reason codes (stored on CustomerOrder.cancellationReason). */
export const AUTO_CANCEL_NO_ENGAGEMENT =
  'AUTO_CANCELLED_NO_PICKER_OR_RIDER_WITHIN_30_MINUTES' as const;

export const AUTO_CANCEL_MAX_LIFETIME = 'AUTO_CANCELLED_EXCEEDED_60_MINUTES' as const;

export type AutoCancelReasonCode =
  | typeof AUTO_CANCEL_NO_ENGAGEMENT
  | typeof AUTO_CANCEL_MAX_LIFETIME;

export const CANCELLATION_SOURCE_SYSTEM = 'SYSTEM' as const;

/** Minutes from createdAt with no darkstore claim and no rider accept. */
export function noEngagementCancelMinutes(): number {
  return Math.max(1, Number(process.env.ORDER_AUTO_CANCEL_NO_ENGAGEMENT_MINUTES || 30));
}

/** Absolute max order lifetime from createdAt (undelivered). */
export function maxLifetimeCancelMinutes(): number {
  return Math.max(
    noEngagementCancelMinutes(),
    Number(process.env.ORDER_AUTO_CANCEL_MAX_LIFETIME_MINUTES || 60),
  );
}

export function autoCancelSweepIntervalMs(): number {
  return Math.max(15_000, Number(process.env.ORDER_AUTO_CANCEL_INTERVAL_MS || 30_000));
}

export function customerFacingAutoCancelNote(
  reason: AutoCancelReasonCode,
  orderNumber: string,
): string {
  const num = orderNumber || 'your order';
  if (reason === AUTO_CANCEL_NO_ENGAGEMENT) {
    return `Order ${num} was automatically cancelled because no picker or rider accepted it within ${noEngagementCancelMinutes()} minutes. Any amount you paid will be refunded if applicable.`;
  }
  return `Order ${num} was automatically cancelled because it was not delivered within ${maxLifetimeCancelMinutes()} minutes of placement. Any amount you paid will be refunded if applicable.`;
}
