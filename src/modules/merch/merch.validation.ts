import { z } from 'zod';

export const createStockConflictSchema = z
  .object({
    sku: z.string().trim().min(1),
    name: z.string().trim().min(1),
    category: z.string().trim().min(1),
    region: z.string().trim().min(1),
    severity: z.enum(['High', 'Medium', 'Low']).optional(),
    availableStock: z.number(),
    committedStock: z.number(),
    shortfall: z.number(),
    status: z.enum(['Open', 'Resolved', 'In Progress']).optional(),
  })
  .strict();

export const createPromoUpliftSchema = z
  .object({
    month: z.string().trim().min(1),
    uplift: z.number(),
    revenue: z.number(),
    campaignsCount: z.number(),
    topCategory: z.string().trim().min(1),
  })
  .strict();
