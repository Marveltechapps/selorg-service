import { z } from 'zod';
import { isStaffEmailAllowed, staffEmailError } from '../../config/staff-email';

const phone = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number');

const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(72, 'Password must be 72 characters or fewer')
  .regex(/[A-Za-z]/, 'Password must include a letter')
  .regex(/[0-9]/, 'Password must include a number');

const stallRef = z.string().trim().regex(/^[a-f\d]{24}$/i, 'Choose a container stall');
const stallIds = z
  .array(stallRef, { error: 'Choose at least one stall' })
  .min(1, 'Choose at least one stall')
  .max(20, 'A manager can run at most 20 stalls')
  .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, 'Each stall can only be picked once');

export const createStallSchema = z.object({
  name: z.string().trim().min(2, 'Stall name is required').max(80),
  darkStoreId: z.string().trim().min(1, 'Choose a dark store'),
  address: z.string().trim().min(3, 'Stall address is required').max(200),
});

export const updateStallSchema = z.object({
  status: z.enum(['active', 'inactive']),
});

export const createManagerSchema = z
  .object({
    name: z
      .string({ error: 'Manager name is required' })
      .trim()
      .min(2, 'Manager name is required')
      .max(80)
      .regex(/^[\p{L} .'-]+$/u, 'Name can only contain letters, spaces, dots and hyphens'),
    email: z
      .string({ error: 'Work email is required' })
      .trim()
      .toLowerCase()
      .email('Enter a valid work email')
      .refine((v) => isStaffEmailAllowed(v), staffEmailError),
    password,
    phone,
    stallIds: stallIds.optional(),
    stallId: stallRef.optional(),
  })
  .strict()
  .refine((v) => (v.stallIds?.length ?? 0) > 0 || !!v.stallId, { message: 'Choose at least one stall', path: ['stallIds'] })
  .transform(({ stallId, stallIds: ids, ...rest }) => ({ ...rest, stallIds: ids ?? [stallId as string] }));

export const assignStallsSchema = z
  .object({
    stallIds,
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const updateManagerSchema = z
  .object({
    status: z.enum(['active', 'inactive']).optional(),
    password: password.optional(),
  })
  .refine((value) => value.status !== undefined || value.password !== undefined, {
    message: 'Provide a status or a new password',
  });

export const recordSchema = z
  .object({
    customerName: z.string().trim().min(2, 'Customer name is required').max(80),
    phone,
    locality: z.string().trim().min(2, 'Locality is required').max(120),
    appDownloaded: z.boolean(),
    orderPlaced: z.boolean(),
    notes: z.string().trim().max(300).optional(),
    stallId: z.string().trim().min(1).optional(),
  })
  .refine((value) => !value.orderPlaced || value.appDownloaded, {
    message: 'A customer who placed an order has already downloaded the app',
    path: ['appDownloaded'],
  });

export type CreateStallInput = z.infer<typeof createStallSchema>;
export type UpdateStallInput = z.infer<typeof updateStallSchema>;
export type CreateManagerInput = z.output<typeof createManagerSchema>;
export type AssignStallsInput = z.output<typeof assignStallsSchema>;
export type UpdateManagerInput = z.infer<typeof updateManagerSchema>;
export type RecordInput = z.infer<typeof recordSchema>;
