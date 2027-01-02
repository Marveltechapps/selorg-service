import { getBrand } from '../../config/brand';
/**
 * Rider-app remote configuration. Every value here is hard-coded in the app's
 * `src/config/environment.ts` today; serving it from the API means a helpline
 * number or a deposit limit can change without a store release.
 *
 * Values are read from the environment so they are deployable per-stage without
 * a schema migration; the defaults match the app's current constants exactly.
 */

function num(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  return value === 'true' || value === '1';
}

export const pickerConfig = {
  /** Login codes are 4 digits. Delivery proof codes use the same length. */
  otpLength: 4,
  get otpResendSeconds() { return num('PICKER_OTP_RESEND_SECONDS', 24); },
  /** Max OTP sends per identifier inside `otpThrottleWindowMinutes`. */
  get otpMaxSendsPerWindow() { return num('PICKER_OTP_MAX_SENDS', 3); },
  get otpThrottleWindowMinutes() { return num('PICKER_OTP_THROTTLE_WINDOW_MINUTES', 15); },
  get otpMaxVerifyAttempts() { return num('PICKER_OTP_MAX_VERIFY_ATTEMPTS', 5); },
  /** Access-token lifetime. Refresh rotates it; a year-long token stays valid on a lost phone. */
  get tokenTtlDays() { return num('PICKER_TOKEN_TTL_DAYS', 7); },
  /**
   * Sliding session idle limit: max age since the last login/refresh (`sessionStartedAt`).
   * Aligns with HSD's rotating refresh-token window (30d). Override with PICKER_SESSION_MAX_AGE_DAYS.
   */
  get sessionMaxAgeDays() {
    const days = num('PICKER_SESSION_MAX_AGE_DAYS', 30);
    return Number.isFinite(days) && days >= 1 && days <= 365 ? Math.floor(days) : 30;
  },
  /** Newly added bank accounts cannot be paid out until this many hours have passed. */
  get bankAccountHoldHours() { return num('PICKER_BANK_HOLD_HOURS', 24); },
  /** A recent on-site GPS fix may stand in for a missing one, and the punch is flagged for review. */
  get locationGraceMinutes() { return num('PICKER_LOCATION_GRACE_MINUTES', 10); },

  /** ₹2,000 — the FloatCash screen's stated carry limit. */
  get codDepositLimit() { return num('PICKER_COD_DEPOSIT_LIMIT', 2000); },
  /** Cash a rider may still hold when ending a shift. */
  get codOfflineCarryLimit() { return num('PICKER_COD_OFFLINE_CARRY_LIMIT', 0); },

  get supportPhone() { return str('PICKER_SUPPORT_PHONE', getBrand().contact.workforceSupportPhone); },
  get supportEmail() { return str('PICKER_SUPPORT_EMAIL', getBrand().contact.workforceSupportEmail); },
  get supportHours() { return str('PICKER_SUPPORT_HOURS', '24×7'); },
  get supportEmailSlaHours() { return num('PICKER_SUPPORT_EMAIL_SLA_HOURS', 4); },
  /** Live-chat staffing window in IST, `HH:MM-HH:MM` (may wrap midnight) or `24x7`. */
  get supportChatHours() { return str('PICKER_SUPPORT_CHAT_HOURS', '24x7'); },
  /** Kill switch for live chat (e.g. no agents on shift). */
  get supportChatEnabled() { return bool('PICKER_SUPPORT_CHAT_ENABLED', true); },

  get minSupportedVersion() { return str('PICKER_MIN_SUPPORTED_VERSION', '1.0.0'); },
  get latestVersion() { return str('PICKER_LATEST_VERSION', '1.3.0'); },
  get updateUrl() { return process.env.PICKER_UPDATE_URL || null; },

  get bulkDeliveryEnabled() { return bool('PICKER_FEATURE_BULK_DELIVERY', true); },
  /** Email OTP is available via Resend; set PICKER_FEATURE_EMAIL_LOGIN=false to hide it in the app. */
  get emailLoginEnabled() { return bool('PICKER_FEATURE_EMAIL_LOGIN', true); },

  get locationPingSeconds() { return num('PICKER_LOCATION_PING_SECONDS', 15); },
  get offerExpirySeconds() { return num('PICKER_ORDER_OFFER_EXPIRY_SECONDS', 300); },

  /** Per-order rider payout, matching `dispatch.service`'s admin-side constants. */
  get payoutBase() { return num('RIDER_EARNING_BASE_INR', 25); },
  get payoutPerKm() { return num('RIDER_EARNING_PER_KM_INR', 8); },
  get minutesPerKm() { return num('RIDER_MINUTES_PER_KM', 3); },
  get minutesPerStopBuffer() { return num('RIDER_MINUTES_PER_STOP_BUFFER', 5); },
  /** Flat per-stop rate for bulk batches, on top of the batch base. */
  get bulkStopPayout() { return num('RIDER_BULK_STOP_PAYOUT_INR', 26); },
  get bulkBatchBasePayout() { return num('RIDER_BULK_BATCH_BASE_INR', 120); },

  get estimatedReviewHours() { return num('PICKER_ONBOARDING_REVIEW_HOURS', 4); },
  /**
   * Delay before a submitted PENDING picker is auto-approved.
   * Default `-1` leaves KYC on the admin Picker Approvals queue, matching rider review.
   * Set a non-negative millisecond delay only for demo or local review-animation testing.
   */
  get autoApproveAfterMs() { return num('PICKER_AUTO_APPROVE_AFTER_MS', -1); },
  get minRatedTripsForRating() { return num('PICKER_MIN_RATED_TRIPS', 5); },

  /** Weekly payout run, 0 = Sunday. Default Monday, matching "Every Monday · UPI". */
  get payoutWeekday() { return num('PICKER_PAYOUT_WEEKDAY', 1); },
  get payoutScheduleLabel() { return str('PICKER_PAYOUT_SCHEDULE_LABEL', 'Every Monday · UPI'); },

  get maxUploadBytes() { return num('PICKER_MAX_UPLOAD_BYTES', 10 * 1024 * 1024); },

  /** Workforce-app geofence; frontend `config.geofenceMeters` is 150. */
  get geofenceMeters() { return num('PICKER_GEOFENCE_METERS', 150); },
  get minWithdrawal() { return num('PICKER_MIN_WITHDRAWAL', 100); },
  /** Overtime multiplier applied to the shift hourly rate. */
  get overtimeMultiplier() { return num('PICKER_OT_MULTIPLIER', 1.5); },
  /** Day of month net payout lands (mock uses the 5th). */
  get payoutDayOfMonth() { return num('PICKER_PAYOUT_DAY_OF_MONTH', 5); },
  get defaultShiftMinutes() { return num('PICKER_DEFAULT_SHIFT_MINUTES', 9 * 60); },
  get defaultHourlyRate() { return num('PICKER_DEFAULT_HOURLY_RATE', 100); },
  /** Pick speed (units/hour) that fills the Home speed bar to 100%. */
  get targetUnitsPerHour() { return num('PICKER_TARGET_UNITS_PER_HOUR', 60); },
  /** Fallbacks when a hub has no `PickerSlaConfig` row. */
  get lateToleranceMinutes() { return num('PICKER_LATE_TOLERANCE_MINUTES', 5); },
  get overtimeGraceMinutes() { return num('PICKER_OT_GRACE_MINUTES', 10); },
  /**
   * Delay before the sweep closes a session past its expected punch-out (punch-in +
   * scheduled duration). The stored punch-out is always the expected instant.
   */
  get autoCheckoutAfterMinutes() { return num('PICKER_AUTO_CHECKOUT_AFTER_MINUTES', 0); },
  /** Break allowance per shift session when the shift has no `breakDuration`. */
  get defaultBreakMinutes() { return num('PICKER_DEFAULT_BREAK_MINUTES', 30); },
};

/** Whether live chat is staffed right now, per `supportChatHours` evaluated in IST. */
export function isSupportChatOnline(now: Date = new Date()): boolean {
  if (!pickerConfig.supportChatEnabled) return false;
  const hours = pickerConfig.supportChatHours.replace(/\s/g, '').toLowerCase();
  if (hours === '24x7' || hours === '24×7') return true;
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(hours);
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const istMinutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return start <= end
    ? istMinutes >= start && istMinutes < end
    : istMinutes >= start || istMinutes < end;
}

export const PICKER_LANGUAGE_CATALOG = [
  { code: 'en', native: 'English', english: 'English' },
];

export { VEHICLE_LABELS } from './picker.format';

/**
 * After approval a worker cannot pick a new hub from the profile screen.
 * On-site GPS (`/dark-store-login`) or an admin change is required.
 */
export function workerHubIsLocked(user: { status?: string | null; approvedAt?: Date | string | null } | null | undefined): boolean {
  if (!user) return false;
  if (user.approvedAt) return true;
  const status = String(user.status || '').toUpperCase();
  return status === 'ACTIVE' || status === 'INACTIVE' || status === 'SUSPENDED';
}

/** Maps `PickerUser.status` (SCREAMING_CASE) to the lowercase enum the contract exposes. */
export function toApiAccountStatus(status?: string | null): 'pending' | 'active' | 'inactive' | 'rejected' | 'suspended' {
  switch (String(status || '').toUpperCase()) {
    case 'ACTIVE': return 'active';
    case 'INACTIVE': return 'inactive';
    case 'REJECTED': return 'rejected';
    case 'SUSPENDED': return 'suspended';
    default: return 'pending';
  }
}
