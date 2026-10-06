import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');

export { saveStoreAuditCountsSchema as saveWarehouseAuditCountsSchema, cancelStoreAuditSchema as cancelWarehouseAuditSchema } from '../store-audit/store-audit.validation';
export type { SaveStoreAuditCountsInput as SaveWarehouseAuditCountsInput } from '../store-audit/store-audit.validation';

export const startWarehouseAuditSchema = z
  .object({
    warehouseId: objectId,
    scope: z.enum(['full', 'selected']).default('full'),
    productIds: z.array(objectId).max(1000).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.scope === 'full' || (v.productIds?.length ?? 0) > 0, {
    message: 'Pick at least one product to audit',
    path: ['productIds'],
  });
export type StartWarehouseAuditInput = z.infer<typeof startWarehouseAuditSchema>;

export const warehouseAuditIdParamsSchema = z.object({
  id: z.string().regex(/^WAUD-[A-Z0-9-]+$/, 'Invalid audit id'),
});

export const listWarehouseAuditsQuerySchema = z.object({
  warehouseId: objectId.optional(),
  status: z.enum(['in_progress', 'submitted', 'cancelled']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListWarehouseAuditsQuery = z.infer<typeof listWarehouseAuditsQuerySchema>;
