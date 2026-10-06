import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const qty = z.number().int('Quantities must be whole numbers').min(0).max(1_000_000);

export const createGoodsReceiptSchema = z
  .object({
    warehouseId: objectId,
    supplierName: z.string().trim().min(2, 'Supplier is required').max(120),
    invoiceNumber: z
      .string()
      .trim()
      .min(1, 'Invoice number is required')
      .max(40)
      .regex(/^[A-Za-z0-9/_-]+$/, 'Invoice number can use letters, numbers, / - _'),
    poNumber: z.string().trim().max(40).optional(),
    expectedDate: z.coerce.date().optional(),
    notes: z.string().trim().max(500).optional(),
    lines: z
      .array(
        z.object({
          productId: objectId,
          expectedQty: qty.min(1, 'Expected quantity must be at least 1'),
          unitCost: z.number().min(0).max(10_000_000).optional(),
        }),
      )
      .min(1, 'Add at least one product')
      .max(200),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.lines.forEach((line, i) => {
      if (seen.has(line.productId)) ctx.addIssue({ code: 'custom', path: ['lines', i, 'productId'], message: 'Each product can only be listed once' });
      seen.add(line.productId);
    });
  });
export type CreateGoodsReceiptInput = z.infer<typeof createGoodsReceiptSchema>;

export const recordReceiptLinesSchema = z.object({
  lines: z
    .array(
      z
        .object({
          productId: objectId,
          receivedQty: qty,
          rejectedQty: qty.default(0),
          batchNo: z.string().trim().max(40).optional(),
          expiryDate: z.coerce.date().optional(),
        })
        .refine((l) => l.rejectedQty <= l.receivedQty, { message: 'Rejected cannot exceed received', path: ['rejectedQty'] }),
    )
    .min(1)
    .max(200),
});
export type RecordReceiptLinesInput = z.infer<typeof recordReceiptLinesSchema>;

export const rejectGoodsReceiptSchema = z.object({ reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(300) });

export const goodsReceiptIdParamsSchema = z.object({ id: z.string().regex(/^GRN-[A-Z0-9-]+$/, 'Invalid GRN number') });

export const listGoodsReceiptsQuerySchema = z.object({
  warehouseId: objectId.optional(),
  status: z.enum(['expected', 'receiving', 'completed', 'rejected', 'cancelled']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListGoodsReceiptsQuery = z.infer<typeof listGoodsReceiptsQuerySchema>;
