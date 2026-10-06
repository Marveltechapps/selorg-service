import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const qty = z.coerce.number().int('Must be a whole number').min(0, 'Cannot be negative').max(1_000_000);

export const addStoreInventorySchema = z.object({
  storeId: objectId,
  productId: objectId,
  quantity: qty.optional().default(0),
  lowStockThreshold: qty.optional().default(5),
  isAvailable: z.boolean().optional().default(true),
});
export type AddStoreInventoryInput = z.infer<typeof addStoreInventorySchema>;

export const updateStoreInventorySchema = z
  .object({ quantity: qty, lowStockThreshold: qty, isAvailable: z.boolean() })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateStoreInventoryInput = z.infer<typeof updateStoreInventorySchema>;

export const inventoryIdParamsSchema = z.object({ id: objectId });

export const addWarehouseInventorySchema = z.object({
  warehouseId: objectId,
  productId: objectId,
  quantity: qty.optional().default(0),
  lowStockThreshold: qty.optional().default(5),
  isAvailable: z.boolean().optional().default(true),
});
export type AddWarehouseInventoryInput = z.infer<typeof addWarehouseInventorySchema>;

export const updateWarehouseInventorySchema = updateStoreInventorySchema;
export type UpdateWarehouseInventoryInput = UpdateStoreInventoryInput;
