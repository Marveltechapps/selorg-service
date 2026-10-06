import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const role = z.enum(['manager', 'picker', 'delivery_boy']);
const shift = z.enum(['morning', 'afternoon', 'evening', 'night', 'full_day']);
const phone = z
  .string()
  .trim()
  .refine((v) => v === '' || /^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/.test(v), 'Enter a valid 10-digit Indian mobile number');

export const createDarkStoreUserSchema = z.object({
  darkStoreId: objectId,
  name: z.string().trim().min(2, 'Full name is required').max(80),
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  phone: phone.optional().default(''),
  role,
  shift,
  isActive: z.boolean().optional().default(true),
});
export type CreateDarkStoreUserInput = z.infer<typeof createDarkStoreUserSchema>;

export const updateDarkStoreUserSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().toLowerCase().email('Enter a valid email'),
    phone,
    role,
    shift,
    isActive: z.boolean(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateDarkStoreUserInput = z.infer<typeof updateDarkStoreUserSchema>;

export const darkStoreUserIdParamsSchema = z.object({ id: objectId });
