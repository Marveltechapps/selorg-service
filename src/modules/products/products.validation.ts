import { z } from 'zod';

export const productDetailQuerySchema = z.object({
  storeId: z.string().trim().optional(),
});
export type ProductDetailQuery = z.infer<typeof productDetailQuerySchema>;
