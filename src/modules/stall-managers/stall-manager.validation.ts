import { z } from 'zod';

const phone = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number');

const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .regex(/[A-Za-z]/, 'Password must include a letter')
  .regex(/[0-9]/, 'Password must include a number');

export const createStallSchema = z.object({
  name: z.string().trim().min(2, 'Stall name is required').max(80),
  darkStoreId: z.string().trim().min(1, 'Choose a dark store'),
  address: z.string().trim().min(3, 'Stall address is required').max(200),
});

export const updateStallSchema = z.object({
  status: z.enum(['active', 'inactive']),
});

export const createManagerSchema = z.object({
  name: z.string().trim().min(2, 'Manager name is required').max(80),
  email: z.string().trim().email('Valid email is required'),
  password,
  phone,
  stallId: z.string().trim().min(1, 'Choose a container stall'),
});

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
export type CreateManagerInput = z.infer<typeof createManagerSchema>;
export type UpdateManagerInput = z.infer<typeof updateManagerSchema>;
export type RecordInput = z.infer<typeof recordSchema>;
