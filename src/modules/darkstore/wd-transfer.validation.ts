import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const qty = z.coerce.number().int('Quantity must be a whole number');

const requestItem = z.object({
  product_id: objectId.optional(),
  product_name: z.string().trim().max(200).optional().default(''),
  sku: z.string().trim().min(1, 'SKU is required').max(64),
  requested_qty: qty.min(1, 'Quantity must be at least 1').max(100_000),
});

const uniqueSkus = (items: Array<{ sku: string }>) => new Set(items.map((i) => i.sku.toLowerCase())).size === items.length;

const items = z
  .array(requestItem)
  .min(1, 'Add at least one item')
  .max(200)
  .refine(uniqueSkus, 'Each SKU can only appear once');

export const createWDTransferSchema = z.object({
  warehouse_id: objectId,
  items,
  notes: z.string().trim().max(500).optional(),
});
export type CreateWDTransferInput = z.infer<typeof createWDTransferSchema>;

export const updateWDTransferSchema = z
  .object({ items, notes: z.string().trim().max(500) })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateWDTransferInput = z.infer<typeof updateWDTransferSchema>;

export const cancelWDTransferSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason for cancelling').max(300),
});

export const receiveWDTransferSchema = z.object({
  items: z
    .array(z.object({ sku: z.string().trim().min(1), received_qty: qty.min(0, 'Received quantity cannot be negative') }))
    .optional(),
});
export type ReceiveWDTransferInput = z.infer<typeof receiveWDTransferSchema>;

export const transferIdParamsSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'Invalid transfer id'),
});

const lineSku = z.string().trim().min(1).max(64);

export const acceptWDTransferSchema = z.object({
  items: z
    .array(z.object({ sku: lineSku, approved_qty: qty.min(0, 'Approved quantity cannot be negative').max(100_000) }))
    .max(200)
    .refine(uniqueSkus, 'Each SKU can only appear once')
    .optional(),
  note: z.string().trim().max(300).optional(),
});
export type AcceptWDTransferInput = z.infer<typeof acceptWDTransferSchema>;

export const rejectWDTransferSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason for rejecting (at least 3 characters)').max(300),
});

export const packWDTransferSchema = z.object({
  items: z
    .array(z.object({ sku: lineSku, packed_qty: qty.min(0, 'Packed quantity cannot be negative').max(100_000) }))
    .max(200)
    .refine(uniqueSkus, 'Each SKU can only appear once')
    .optional(),
});
export type PackWDTransferInput = z.infer<typeof packWDTransferSchema>;

export const dispatchWDTransferSchema = z.object({
  driver_name: z.string().trim().min(2, 'Driver name is required').max(80),
  driver_phone: z
    .string()
    .trim()
    .regex(/^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/, 'Enter a valid 10-digit Indian mobile number'),
  vehicle_no: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{0,3}[\s-]?\d{1,4}$/, 'Enter a valid vehicle number, e.g. TN 01 AB 1234'),
  notes: z.string().trim().max(300).optional(),
});
export type DispatchWDTransferInput = z.infer<typeof dispatchWDTransferSchema>;
