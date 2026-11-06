import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');

export const BULK_STOCK_MAX_QTY = 1_000_000;

const selectionShape = {
  mode: z.enum(['add', 'set']),
  quantity: z.number().int('Quantity must be a whole number').min(1, 'Quantity must be at least 1').max(BULK_STOCK_MAX_QTY),
  allStores: z.boolean(),
  storeIds: z.array(objectId).max(500).optional().default([]),
  allProducts: z.boolean(),
  productIds: z.array(objectId).max(5_000).optional().default([]),
  allCategories: z.boolean().optional().default(true),
  categoryIds: z.array(objectId).max(500).optional().default([]),
  status: z.enum(['all', 'active', 'inactive', 'draft']).optional().default('all'),
  q: z.string().trim().max(120).optional().default(''),
  warehouseId: objectId.optional(),
  saleableOnly: z.boolean().optional().default(false),
};

function refineSelection(
  value: {
    allStores: boolean;
    storeIds: string[];
    allProducts: boolean;
    productIds: string[];
    allCategories: boolean;
    categoryIds: string[];
  },
  ctx: z.RefinementCtx,
): void {
  if (!value.allStores && value.storeIds.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['storeIds'], message: 'Select at least one dark store, or choose all active dark stores.' });
  }
  if (!value.allProducts && value.productIds.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['productIds'], message: 'Select at least one product, or choose all products.' });
  }
  if (!value.allCategories && value.categoryIds.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['categoryIds'], message: 'Select at least one category, or choose all categories.' });
  }
}

export const bulkStockPreviewSchema = z.object(selectionShape).superRefine(refineSelection);
export type BulkStockPreviewInput = z.infer<typeof bulkStockPreviewSchema>;

export const bulkStockLoadSchema = z
  .object({
    ...selectionShape,
    idempotencyKey: z.string().trim().regex(/^[A-Za-z0-9_-]{8,80}$/, 'Invalid idempotency key'),
  })
  .superRefine(refineSelection);
export type BulkStockLoadInput = z.infer<typeof bulkStockLoadSchema>;

export const bulkStockJobParamsSchema = z.object({
  jobId: objectId,
});
