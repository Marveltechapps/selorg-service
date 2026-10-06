import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const name = z.string().trim().min(2, 'Name must be at least 2 characters').max(60);
const zone = z.string().trim().min(1, 'Zone is required').max(40);
const bagSlots = z.coerce.number().int('Bag slots must be a whole number').min(1, 'At least 1 bag slot').max(50, 'At most 50 bag slots');

export const createStagingRackSchema = z.object({
  darkStoreId: objectId,
  name,
  zone,
  bagSlots,
  rackIdentifier: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9-]{1,12}$/, 'Rack identifier can only use letters, numbers and hyphens (max 12)'),
});
export type CreateStagingRackInput = z.infer<typeof createStagingRackSchema>;

export const updateStagingRackSchema = z
  .object({ name, zone, bagSlots, status: z.enum(['active', 'inactive']) })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateStagingRackInput = z.infer<typeof updateStagingRackSchema>;

export const stagingRackIdParamsSchema = z.object({ id: objectId });
