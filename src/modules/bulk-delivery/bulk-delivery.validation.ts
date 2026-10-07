import mongoose from 'mongoose';
import { z } from 'zod';

export const VEHICLE_TYPES = ['E-Auto', 'Van', 'Car', 'Motorbike (Gas)', 'Electric Scooter', 'Bicycle'] as const;
export const FUEL_TYPES = ['EV', 'Petrol', 'Diesel', 'Other'] as const;
export const BULK_VEHICLE_TYPES: ReadonlySet<string> = new Set(['E-Auto', 'Van', 'Car']);
export const RETIRE_REASONS = ['end_of_life', 'accident_writeoff', 'sold', 'lease_ended', 'other'] as const;
export const VEHICLE_TABS = ['all', 'bulk', 'single', 'service', 'documents', 'retired'] as const;

export type VehicleType = (typeof VEHICLE_TYPES)[number];

/** Fuel each vehicle type can run on. */
const FUEL_FOR_TYPE: Record<VehicleType, readonly string[]> = {
  'E-Auto': ['EV'],
  'Electric Scooter': ['EV'],
  Bicycle: ['Other'],
  Van: ['EV', 'Petrol', 'Diesel'],
  Car: ['EV', 'Petrol', 'Diesel'],
  'Motorbike (Gas)': ['Petrol'],
};

/** Indian registration (TN09AB1234) or Bharat series (22BH1234AA), stored without spaces. */
const REGISTRATION_RE = /^([A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}|\d{2}BH\d{4}[A-Z]{1,2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const objectId = (label: string) => z.string().trim().refine((v) => mongoose.isValidObjectId(v), `Choose a ${label}`);
const dateString = z.string().trim().regex(DATE_RE, 'Use a valid date').refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Use a valid date');
const registration = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s-]+/g, '').toUpperCase())
  .refine((v) => REGISTRATION_RE.test(v), 'Enter a valid registration number, e.g. TN09AB1234');

export function todayIst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const vehicleFields = {
  registration: registration.optional(),
  type: z.enum(VEHICLE_TYPES),
  fuelType: z.enum(FUEL_TYPES),
  homeStoreId: objectId('home dark store'),
  capacityBags: z.coerce.number().int('Whole bags only').min(1, 'At least 1 bag').max(200, 'At most 200 bags').optional(),
  capacityKg: z.coerce.number().min(1, 'At least 1 kg').max(2000, 'At most 2000 kg').optional(),
  rcValidTill: dateString.optional(),
  insuranceValidTill: dateString.optional(),
  pucValidTill: dateString.optional(),
  odometerKm: z.coerce.number().min(0).max(1_000_000).optional(),
  notes: z.string().trim().max(300).optional(),
};

type VehicleShape = {
  registration?: string;
  type?: VehicleType;
  fuelType?: string;
  capacityBags?: number;
  rcValidTill?: string;
  insuranceValidTill?: string;
};

/** Cross-field rules shared by create and the merged state of an edit. */
export function vehicleIssues(v: VehicleShape): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  if (!v.type) return issues;
  const motorised = v.type !== 'Bicycle';
  if (v.fuelType && !FUEL_FOR_TYPE[v.type].includes(v.fuelType)) {
    issues.push({ path: 'fuelType', message: `${v.type} runs on ${FUEL_FOR_TYPE[v.type].join(' / ')}` });
  }
  if (motorised && !v.registration) issues.push({ path: 'registration', message: 'Registration number is required' });
  if (motorised && !v.rcValidTill) issues.push({ path: 'rcValidTill', message: 'RC validity is required' });
  if (motorised && !v.insuranceValidTill) issues.push({ path: 'insuranceValidTill', message: 'Insurance validity is required' });
  if (BULK_VEHICLE_TYPES.has(v.type) && !v.capacityBags) issues.push({ path: 'capacityBags', message: 'Bag capacity is required for bulk vehicles' });
  return issues;
}

export const createVehicleSchema = z
  .object(vehicleFields)
  .strict()
  .superRefine((v, ctx) => {
    for (const issue of vehicleIssues(v)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message });
    const today = todayIst();
    for (const key of ['rcValidTill', 'insuranceValidTill'] as const) {
      if (v[key] && v[key]! < today) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'Document has already expired' });
    }
  });

export const updateVehicleSchema = z
  .object({
    ...Object.fromEntries(Object.entries(vehicleFields).map(([k, s]) => [k, (s as z.ZodTypeAny).optional()])),
    updatedAt: z.string().datetime({ offset: true, message: 'updatedAt is required' }),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Nothing to update');

export const retireVehicleSchema = z
  .object({
    reason: z.enum(RETIRE_REASONS, { errorMap: () => ({ message: 'Choose why the vehicle is retired' }) }),
    note: z.string().trim().min(5, 'Add a note (at least 5 characters)').max(300),
  })
  .strict();

export const vehicleListQuerySchema = z.object({
  q: z.string().trim().max(40).optional(),
  tab: z.enum(VEHICLE_TABS).default('all'),
  storeId: objectId('dark store').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const idParamsSchema = z.object({ id: objectId('record') });

export type CreateVehicleInput = z.infer<typeof createVehicleSchema>;
export type UpdateVehicleInput = Partial<z.infer<typeof createVehicleSchema>> & { updatedAt: string };
export type RetireVehicleInput = z.infer<typeof retireVehicleSchema>;
export type VehicleListQuery = z.infer<typeof vehicleListQuerySchema>;
