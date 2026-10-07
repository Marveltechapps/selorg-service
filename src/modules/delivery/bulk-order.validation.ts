import mongoose from 'mongoose';
import { z } from 'zod';

export const BULK_SLOTS = ['06:00 – 08:00', '08:00 – 10:00', '10:00 – 12:00', '14:00 – 16:00', '16:00 – 18:00'] as const;
export const BULK_PAYMENT_METHODS = ['Credit (Net 15)', 'Credit (Net 30)', 'NEFT / RTGS', 'UPI', 'Cash on delivery'] as const;
const MAX_LEAD_DAYS = 60;

export function todayIst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const deliveryDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid delivery date')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Use a valid delivery date')
  .refine((v) => v >= todayIst(), "Delivery date can't be in the past")
  .refine((v) => v <= addDays(todayIst(), MAX_LEAD_DAYS), `Delivery date must be within ${MAX_LEAD_DAYS} days`);

const lines = z
  .array(
    z.object({
      sku: z.string().trim().min(1, 'Choose a product').max(60),
      qty: z.coerce.number().int('Whole units only').min(1, 'Quantity must be at least 1').max(10_000, 'At most 10,000 units per line'),
    }),
  )
  .min(1, 'Add at least one product line')
  .max(50, 'At most 50 product lines')
  .refine((rows) => new Set(rows.map((r) => r.sku.toUpperCase())).size === rows.length, 'Each product can appear only once — combine the quantities');

const text = (min: number, max: number, label: string) =>
  z.string().trim().min(min, `${label} must be at least ${min} characters`).max(max, `${label} must be at most ${max} characters`);

export const createBulkOrderSchema = z
  .object({
    business: text(2, 100, 'Business name'),
    contactName: text(2, 80, 'Contact name'),
    phone: z
      .string()
      .trim()
      .transform((v) => v.replace(/\D/g, '').slice(-10))
      .refine((v) => /^[6-9]\d{9}$/.test(v), 'Enter a 10-digit Indian mobile number'),
    email: z.union([z.string().trim().toLowerCase().email('Enter a valid email'), z.literal('')]).optional(),
    address: text(10, 300, 'Delivery address'),
    storeId: z.string().trim().refine((v) => mongoose.isValidObjectId(v), 'Choose the fulfilling dark store'),
    deliveryDate,
    slot: z.enum(BULK_SLOTS, { errorMap: () => ({ message: 'Choose a delivery slot' }) }),
    paymentMethod: z.enum(BULK_PAYMENT_METHODS, { errorMap: () => ({ message: 'Choose a payment method' }) }),
    items: lines,
  })
  .strict();

export const updateBulkOrderSchema = z
  .object({
    business: text(2, 100, 'Business name').optional(),
    contactName: text(2, 80, 'Contact name').optional(),
    email: z.union([z.string().trim().toLowerCase().email('Enter a valid email'), z.literal('')]).optional(),
    address: text(10, 300, 'Delivery address').optional(),
    deliveryDate: deliveryDate.optional(),
    slot: z.enum(BULK_SLOTS).optional(),
    paymentMethod: z.enum(BULK_PAYMENT_METHODS).optional(),
    items: lines.optional(),
    updatedAt: z.string().datetime({ offset: true, message: 'updatedAt is required' }),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Nothing to update');

export const cancelBulkOrderSchema = z
  .object({ reason: text(5, 300, 'Cancellation reason') })
  .strict();

export type CreateBulkOrderInput = z.infer<typeof createBulkOrderSchema>;
export type UpdateBulkOrderInput = z.infer<typeof updateBulkOrderSchema>;
export type CancelBulkOrderInput = z.infer<typeof cancelBulkOrderSchema>;
