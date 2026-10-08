import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const reasonText = (min: string) => z.string().trim().min(3, min).max(300);

export const createStockTransferSchema = z
  .object({
    fromWarehouseId: objectId,
    toWarehouseId: objectId,
    priority: z.enum(['normal', 'urgent']).default('normal'),
    reason: reasonText('Give a reason for the transfer (at least 3 characters)'),
    lines: z
      .array(
        z.object({
          productId: objectId,
          qty: z.coerce.number().int('Quantities must be whole numbers').min(1, 'Quantity must be at least 1').max(100_000),
        }),
      )
      .min(1, 'Add at least one product')
      .max(200)
      .refine((l) => new Set(l.map((x) => x.productId)).size === l.length, 'Each product can only appear once'),
  })
  .refine((v) => v.fromWarehouseId !== v.toWarehouseId, {
    message: 'Source and destination warehouses must be different',
    path: ['toWarehouseId'],
  });
export type CreateStockTransferInput = z.infer<typeof createStockTransferSchema>;

export const rejectStockTransferSchema = z.object({ reason: reasonText('Give a reason for rejecting (at least 3 characters)') });
export const cancelStockTransferSchema = z.object({ reason: reasonText('Give a reason for cancelling (at least 3 characters)') });

export const dispatchStockTransferSchema = z.object({
  vehicleNo: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{0,3}[\s-]?\d{1,4}$/, 'Enter a valid vehicle number, e.g. TN 01 AB 1234'),
});

export const receiveStockTransferSchema = z.object({
  lines: z
    .array(z.object({ productId: objectId, receivedQty: z.coerce.number().int().min(0, 'Received quantity cannot be negative') }))
    .max(200)
    .optional(),
});
export type ReceiveStockTransferInput = z.infer<typeof receiveStockTransferSchema>;

export const stockTransferIdParamsSchema = z.object({
  id: z.string().regex(/^WTR-[A-Z0-9-]+$/, 'Invalid transfer id'),
});

export const listStockTransfersQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'dispatched', 'received', 'cancelled']).optional(),
  warehouseId: objectId.optional(),
  live: z.enum(['true', 'false', '1', '0']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListStockTransfersQuery = z.infer<typeof listStockTransfersQuerySchema>;
