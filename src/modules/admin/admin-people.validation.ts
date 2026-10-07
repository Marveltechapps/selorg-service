import { z } from 'zod';

const PERSON_NAME = /^[A-Za-z][A-Za-z .'-]*$/;
const INDIAN_MOBILE = /^[6-9]\d{9}$/;
const VEHICLE_REG = /^[A-Z]{2}[ -]?\d{1,2}[ -]?[A-Z]{0,3}[ -]?\d{4}$/;
export const MAX_MANUAL_CREDIT = 10000;
export const MAX_EARNINGS_ADJUSTMENT = 10000;

const personName = z
  .string()
  .trim()
  .min(2, 'Name must be at least 2 characters')
  .max(80, 'Name must be at most 80 characters')
  .regex(PERSON_NAME, 'Name can contain letters, spaces, dots, apostrophes and hyphens only');

const reason = (min: number, max: number, label = 'Reason') =>
  z.string().trim().min(min, `${label} must be at least ${min} characters`).max(max, `${label} must be at most ${max} characters`);

const rupees = (max: number) =>
  z.coerce
    .number({ invalid_type_error: 'Amount must be a number' })
    .positive('Amount must be greater than 0')
    .max(max, `Amount cannot exceed ₹${max.toLocaleString('en-IN')}`)
    .refine((v) => Math.round(v * 100) === v * 100, 'Amount can have at most 2 decimal places');

// ─── Customers ────────────────────────────────────────────────────────────────

export const CUSTOMER_STATUSES = ['active', 'inactive', 'blocked'] as const;

/** Accepts the plain status or the dashboard's `{ label }` badge. */
const customerStatus = z.preprocess((raw) => {
  const label = typeof raw === 'string' ? raw : (raw as { label?: unknown } | null)?.label;
  return typeof label === 'string' ? label.trim().toLowerCase() : raw;
}, z.enum(CUSTOMER_STATUSES, { errorMap: () => ({ message: 'Status must be active, inactive or blocked' }) }));

export const updateCustomerSchema = z
  .object({
    name: personName.optional(),
    email: z.string().trim().toLowerCase().email('Enter a valid email address').max(120).or(z.literal('')).optional(),
    phoneNumber: z
      .string()
      .trim()
      .transform((v) => v.replace(/\D/g, '').slice(-10))
      .refine((v) => INDIAN_MOBILE.test(v), 'Enter a valid 10-digit Indian mobile number')
      .optional(),
    status: customerStatus.optional(),
    reason: reason(5, 300).optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.email !== undefined || v.phoneNumber !== undefined || v.status !== undefined, {
    message: 'Nothing to update',
  })
  .refine((v) => v.status !== 'blocked' || Boolean(v.reason), {
    message: 'A reason is required to block a customer',
    path: ['reason'],
  });
export type UpdateCustomerInput = z.infer<typeof updateCustomerSchema>;

export const customerWalletCreditSchema = z
  .object({
    amount: rupees(MAX_MANUAL_CREDIT),
    reason: reason(5, 200),
  })
  .strict();
export type CustomerWalletCreditInput = z.infer<typeof customerWalletCreditSchema>;

export const customerNoteSchema = z.object({ note: reason(2, 1000, 'Note') }).strict();
export type CustomerNoteInput = z.infer<typeof customerNoteSchema>;

export const listQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(20) })
  .strict();

// ─── Workforce accounts ───────────────────────────────────────────────────────

/** Admin suspend / reactivate for picker and rider accounts. */
export const workforceStatusSchema = z
  .object({
    status: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim().toUpperCase().replace(/[\s-]+/g, '_') : v),
      z.enum(['ACTIVE', 'SUSPENDED'], { errorMap: () => ({ message: 'Status must be ACTIVE or SUSPENDED' }) }),
    ),
    note: z.string().trim().max(500, 'Reason must be at most 500 characters').optional(),
  })
  .strict()
  .refine((v) => v.status !== 'SUSPENDED' || (v.note?.length ?? 0) >= 5, {
    message: 'A reason of at least 5 characters is required to suspend',
    path: ['note'],
  });
export type WorkforceStatusInput = z.infer<typeof workforceStatusSchema>;

export const RIDER_VEHICLE_TYPES = ['bike', 'scooter', 'ev', 'cycle', 'auto', 'van', 'ev_auto'] as const;
export const EMERGENCY_RELATIONS = ['Spouse', 'Parent', 'Sibling', 'Friend'] as const;

export const updateRiderProfileSchema = z
  .object({
    name: personName.optional(),
    email: z.string().trim().toLowerCase().email('Enter a valid email address').max(120).or(z.literal('')).optional(),
    vehicleType: z.enum(RIDER_VEHICLE_TYPES, { errorMap: () => ({ message: 'Choose a valid vehicle type' }) }).optional(),
    vehicleRegistrationNumber: z
      .string()
      .trim()
      .toUpperCase()
      .regex(VEHICLE_REG, 'Enter a valid registration number, e.g. TN 09 AB 1234')
      .or(z.literal(''))
      .optional(),
    emergencyContact: z
      .object({
        name: personName,
        phone: z.string().trim().regex(INDIAN_MOBILE, 'Enter a valid 10-digit Indian mobile number'),
        relation: z.enum(EMERGENCY_RELATIONS).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });
export type UpdateRiderProfileInput = z.infer<typeof updateRiderProfileSchema>;

export const adjustEarningsSchema = z
  .object({
    type: z.enum(['credit', 'debit'], { errorMap: () => ({ message: 'Type must be credit or debit' }) }),
    amount: rupees(MAX_EARNINGS_ADJUSTMENT),
    reason: reason(5, 200),
  })
  .strict();
export type AdjustEarningsInput = z.infer<typeof adjustEarningsSchema>;

// ─── Weekly payout runs ───────────────────────────────────────────────────────

export const PAYOUT_WORKFORCES = ['rider', 'picker'] as const;

export const generatePayoutRunSchema = z
  .object({
    weekStart: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'weekStart must be YYYY-MM-DD')
      .refine((v) => {
        const d = new Date(`${v}T00:00:00Z`);
        return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && d.getUTCDay() === 1;
      }, 'weekStart must be a Monday'),
    workforce: z.enum(PAYOUT_WORKFORCES, { errorMap: () => ({ message: 'Workforce must be rider or picker' }) }),
  })
  .strict();
export type GeneratePayoutRunInput = z.infer<typeof generatePayoutRunSchema>;
