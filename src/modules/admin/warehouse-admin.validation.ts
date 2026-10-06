import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour) time');
const phone = z
  .string()
  .trim()
  .refine((v) => v === '' || /^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/.test(v), 'Enter a valid 10-digit Indian mobile number');

export const idParamsSchema = z.object({ id: objectId });

// ── Warehouse locations ──────────────────────────────────────────────────────

const warehouseFields = {
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(150),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/, 'Code can use letters, numbers and hyphens (2-20 characters)'),
  type: z.enum(['warehouse', 'dark_store']),
  address: z.string().trim().min(5, 'Address is required').max(300),
  city: z.string().trim().min(2, 'City is required').max(100),
  state: z.string().trim().min(2, 'State is required').max(100),
  pincode: z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode'),
  latitude: z.coerce.number().min(-90).max(90).refine((v) => v !== 0, 'Latitude is required'),
  longitude: z.coerce.number().min(-180).max(180).refine((v) => v !== 0, 'Longitude is required'),
  service_radius_km: z.coerce.number().min(1, 'Service radius must be 1-100 km').max(100, 'Service radius must be 1-100 km'),
  status: z.boolean(),
  open_time: hhmm,
  close_time: hhmm,
  max_orders_per_day: z.coerce.number().int().min(1).max(1_000_000),
  max_orders_per_hour: z.coerce.number().int().min(1).max(100_000),
};

type HoursAndCapacity = {
  open_time?: string;
  close_time?: string;
  max_orders_per_day?: number;
  max_orders_per_hour?: number;
};

/** Cross-field rules, shared with the update path once the patch is merged onto the stored record. */
export function warehouseRuleIssues(v: HoursAndCapacity): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  if (v.open_time && v.close_time && v.open_time >= v.close_time) {
    issues.push({ path: 'close_time', message: 'Close time must be after open time' });
  }
  if (v.max_orders_per_day && v.max_orders_per_hour && v.max_orders_per_hour > v.max_orders_per_day) {
    issues.push({ path: 'max_orders_per_hour', message: 'Orders per hour cannot exceed orders per day' });
  }
  return issues;
}

export const createWarehouseLocationSchema = z
  .object({
    ...warehouseFields,
    type: warehouseFields.type.default('warehouse'),
    service_radius_km: warehouseFields.service_radius_km.default(5),
    status: warehouseFields.status.default(true),
    open_time: hhmm.default('09:00'),
    close_time: hhmm.default('21:00'),
    max_orders_per_day: warehouseFields.max_orders_per_day.default(500),
    max_orders_per_hour: warehouseFields.max_orders_per_hour.default(50),
  })
  .superRefine((v, ctx) => {
    for (const issue of warehouseRuleIssues(v)) ctx.addIssue({ code: 'custom', path: [issue.path], message: issue.message });
  });
export type CreateWarehouseLocationInput = z.infer<typeof createWarehouseLocationSchema>;

export const updateWarehouseLocationSchema = z
  .object(warehouseFields)
  .omit({ type: true })
  .partial()
  .strip()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateWarehouseLocationInput = z.infer<typeof updateWarehouseLocationSchema>;

// ── Warehouse staff ──────────────────────────────────────────────────────────

const staffRole = z.enum(['manager', 'picker', 'delivery_boy']);
const staffShift = z.enum(['morning', 'afternoon', 'evening', 'night', 'full_day']);

export const createWarehouseUserSchema = z.object({
  warehouseId: objectId,
  userId: z.string().trim().max(64).optional(),
  name: z.string().trim().min(2, 'Full name is required').max(80),
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  phone: phone.optional().default(''),
  role: staffRole,
  shift: staffShift,
  status: z.boolean().optional().default(true),
});
export type CreateWarehouseUserInput = z.infer<typeof createWarehouseUserSchema>;

export const updateWarehouseUserSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().toLowerCase().email('Enter a valid email'),
    phone,
    role: staffRole,
    shift: staffShift,
    status: z.boolean(),
  })
  .partial()
  .strip()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateWarehouseUserInput = z.infer<typeof updateWarehouseUserSchema>;
