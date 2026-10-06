import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');

export const startStoreAuditSchema = z
  .object({
    darkStoreId: objectId,
    scope: z.enum(['full', 'selected']).default('full'),
    productIds: z.array(objectId).max(500).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.scope === 'full' || (v.productIds?.length ?? 0) > 0, {
    message: 'Pick at least one product to audit',
    path: ['productIds'],
  });
export type StartStoreAuditInput = z.infer<typeof startStoreAuditSchema>;

export const saveStoreAuditCountsSchema = z.object({
  items: z
    .array(
      z.object({
        productId: objectId,
        countedQty: z.coerce.number().int('Counts must be whole numbers').min(0, 'Counts cannot be negative').max(1_000_000).nullable(),
      }),
    )
    .min(1, 'Nothing to save')
    .max(2000),
});
export type SaveStoreAuditCountsInput = z.infer<typeof saveStoreAuditCountsSchema>;

export const cancelStoreAuditSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason for cancelling').max(300),
});

export const storeAuditIdParamsSchema = z.object({
  id: z.string().regex(/^AUD-[A-Z0-9-]+$/, 'Invalid audit id'),
});

export const listStoreAuditsQuerySchema = z.object({
  darkStoreId: objectId.optional(),
  status: z.enum(['in_progress', 'submitted', 'cancelled']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListStoreAuditsQuery = z.infer<typeof listStoreAuditsQuerySchema>;
