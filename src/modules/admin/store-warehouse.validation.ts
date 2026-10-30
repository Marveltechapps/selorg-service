import { z } from 'zod';

export const createStaffSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    warehouseKey: z.string().trim().optional(),
    name: z.string().trim().min(1),
    role: z.enum([
      'Picker',
      'Packer',
      'Loader',
      'Rider',
      'Supervisor',
      'Forklift Operator',
      'QC Inspector',
      'Warehouse Manager',
    ]),
    zone: z.string().nullable().optional(),
    status: z.enum(['Active', 'Break', 'Meeting', 'Offline']).optional(),
    currentShift: z.string().nullable().optional(),
    currentTask: z.string().nullable().optional(),
    storeId: z.string().nullable().optional(),
    storeName: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    shift: z.enum(['morning', 'afternoon', 'evening', 'night', 'full_day']).nullable().optional(),
    joinedAt: z.coerce.date().nullable().optional(),
    joinDate: z.string().nullable().optional(),
    performance: z.number().nullable().optional(),
    productivity: z.number().nullable().optional(),
    hourlyRate: z.number().nullable().optional(),
  })
  .strict();
