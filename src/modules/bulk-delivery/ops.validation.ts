import mongoose from 'mongoose';
import { z } from 'zod';
import { BULK_SLOTS } from '../delivery/bulk-order.validation';
import { EXCEPTION_TYPES, RESOLUTION_CODES } from './exception.model';
import { todayIst } from './bulk-delivery.validation';

export const HOLD_REASONS = ['credit_check', 'po_mismatch', 'client_request', 'address_issue', 'stock_issue', 'other'] as const;
export const OPERATOR_VEHICLE_TYPES = ['auto', 'ev_auto', 'van'] as const;
export const MAX_BATCH_ORDERS = 30;
export const RESCHEDULE_MAX_DAYS = 14;
const ROUTE_LEAD_DAYS = 7;

const objectId = (label: string) => z.string().trim().refine((v) => mongoose.isValidObjectId(v), `Choose a ${label}`);
const note = (min: number, label = 'Note') =>
  z.string().trim().min(min, `${label} must be at least ${min} characters`).max(300, `${label} must be at most 300 characters`);
const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(25);
const q = z.string().trim().max(60).optional();
const orderNumber = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{2,39}$/, 'Use a real order number');
const orderList = z
  .array(orderNumber)
  .min(1, 'Add at least one order')
  .max(MAX_BATCH_ORDERS, `At most ${MAX_BATCH_ORDERS} orders per batch`)
  .refine((v) => new Set(v).size === v.length, 'Each order can be added once');
const hhmm = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm');

function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** `YYYY-MM-DDTHH:mm` read as IST. */
const plannedStart = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use a valid start time')
  .transform((v) => new Date(`${v}:00+05:30`))
  .refine((d) => !Number.isNaN(d.getTime()), 'Use a valid start time')
  .refine((d) => d.getTime() >= Date.now() - 5 * 60_000, 'Start time is in the past')
  .refine((d) => d.getTime() <= Date.now() + ROUTE_LEAD_DAYS * 86_400_000, `Plan routes at most ${ROUTE_LEAD_DAYS} days ahead`);

export const queueQuerySchema = z.object({
  q,
  tab: z.enum(['queued', 'ready', 'held']).default('queued'),
  storeId: z.string().trim().optional(),
  page,
  limit,
});

export const holdOrderSchema = z.object({ reason: z.enum(HOLD_REASONS, { errorMap: () => ({ message: 'Choose why the order is held' }) }), note: note(5) }).strict();
export const releaseHoldSchema = z.object({ note: z.string().trim().max(300).optional() }).strict();

export const batchQuerySchema = z.object({
  q,
  tab: z.enum(['planned', 'active', 'completed']).default('planned'),
  storeId: z.string().trim().optional(),
  page,
  limit,
});

export const createBatchSchema = z
  .object({
    storeId: objectId('dark store'),
    vehicleId: objectId('vehicle'),
    operatorId: objectId('operator'),
    orderNumbers: orderList,
    notes: z.string().trim().max(300).optional(),
  })
  .strict();

export const updateBatchSchema = z
  .object({
    vehicleId: objectId('vehicle').optional(),
    operatorId: objectId('operator').optional(),
    orderNumbers: orderList.optional(),
    notes: z.string().trim().max(300).optional(),
    updatedAt: z.string().datetime({ offset: true, message: 'updatedAt is required' }),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Nothing to update');

export const loadQuerySchema = z.object({
  q,
  tab: z.enum(['to_load', 'loaded', 'dispatched']).default('to_load'),
  page,
  limit,
});

export const routeQuerySchema = z.object({
  q,
  tab: z.enum(['draft', 'published', 'completed']).default('draft'),
  page,
  limit,
});

export const createRouteSchema = z
  .object({
    batchId: z.string().trim().min(1, 'Choose a batch').max(40),
    plannedStart,
    sequence: orderList.optional(),
  })
  .strict();

export const updateRouteSchema = z
  .object({
    plannedStart: plannedStart.optional(),
    sequence: orderList.optional(),
    updatedAt: z.string().datetime({ offset: true, message: 'updatedAt is required' }),
  })
  .strict()
  .refine((v) => v.plannedStart !== undefined || v.sequence !== undefined, 'Nothing to update');

export const stopQuerySchema = z.object({
  q,
  tab: z.enum(['pending', 'delivered', 'failed']).default('pending'),
  batchId: z.string().trim().max(40).optional(),
  page,
  limit,
});

export const deliverStopSchema = z
  .object({
    codCollected: z.coerce.number().min(0).max(10_000_000).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const failStopSchema = z
  .object({
    reason: z.enum(EXCEPTION_TYPES, { errorMap: () => ({ message: 'Choose why the delivery failed' }) }),
    note: note(5),
  })
  .strict();

export const exceptionQuerySchema = z.object({
  q,
  tab: z.enum(['open', 'closed']).default('open'),
  page,
  limit,
});

export const resolveExceptionSchema = z
  .object({
    resolution: z.enum(RESOLUTION_CODES, { errorMap: () => ({ message: 'Choose how it was resolved' }) }),
    note: note(5),
  })
  .strict();

export const rescheduleSchema = z
  .object({
    deliveryDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date')
      .refine((v) => v >= todayIst(), "New date can't be in the past")
      .refine((v) => v <= addDays(todayIst(), RESCHEDULE_MAX_DAYS), `Reschedule within ${RESCHEDULE_MAX_DAYS} days`),
    slot: z.enum(BULK_SLOTS, { errorMap: () => ({ message: 'Choose a delivery slot' }) }),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const operatorQuerySchema = z.object({
  q,
  tab: z.enum(['all', 'on_batch', 'available', 'licence_due', 'inactive']).default('all'),
  storeId: z.string().trim().optional(),
  page,
  limit,
});

/** DL numbers are 2-letter state + 13 digits once spaces and hyphens are removed (TN0920110012345). */
const licenceNumber = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s-]+/g, '').toUpperCase())
  .refine((v) => /^[A-Z]{2}\d{13}$/.test(v), 'Enter a valid driving licence number, e.g. TN09 20110012345');

const operatorFields = {
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
  storeId: objectId('home dark store'),
  vehicleType: z.enum(OPERATOR_VEHICLE_TYPES, { errorMap: () => ({ message: 'Choose the vehicle class' }) }),
  licenceNumber,
  licenceValidTill: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date')
    .refine((v) => v >= todayIst(), 'Licence has already expired'),
  shiftStart: hhmm,
  shiftEnd: hhmm,
  /** Default vehicle; '' clears it. */
  vehicleId: z.union([objectId('vehicle'), z.literal('')]).optional(),
};

export const createOperatorSchema = z
  .object({
    ...operatorFields,
    phone: z
      .string()
      .trim()
      .transform((v) => v.replace(/\D/g, '').slice(-10))
      .refine((v) => /^[6-9]\d{9}$/.test(v), 'Enter a 10-digit Indian mobile number'),
  })
  .strict()
  .refine((v) => v.shiftStart !== v.shiftEnd, { path: ['shiftEnd'], message: 'Shift must have a duration' });

export const updateOperatorSchema = z
  .object({
    name: operatorFields.name.optional(),
    storeId: operatorFields.storeId.optional(),
    vehicleType: operatorFields.vehicleType.optional(),
    licenceNumber: operatorFields.licenceNumber.optional(),
    licenceValidTill: operatorFields.licenceValidTill.optional(),
    shiftStart: hhmm.optional(),
    shiftEnd: hhmm.optional(),
    vehicleId: operatorFields.vehicleId,
    updatedAt: z.string().datetime({ offset: true, message: 'updatedAt is required' }),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Nothing to update');

export const batchOptionsQuerySchema = z.object({ storeId: objectId('dark store'), batchId: z.string().trim().max(40).optional() });
export const batchIdParams = z.object({ batchId: z.string().trim().min(1).max(40) });
export const routeParams = z.object({ routeId: z.string().trim().regex(/^RTE-\d+$/, 'Unknown route') });
export const stopParams = z.object({ batchId: z.string().trim().min(1).max(40), stopId: z.string().trim().min(1).max(20) });
export const orderParams = z.object({ orderNumber: orderNumber });
export const exceptionParams = z.object({ exceptionId: z.string().trim().regex(/^EXC-\d+$/, 'Unknown exception') });
export const operatorParams = z.object({ id: objectId('operator') });

export type HoldOrderInput = z.infer<typeof holdOrderSchema>;
export type CreateBatchInput = z.infer<typeof createBatchSchema>;
export type UpdateBatchInput = z.infer<typeof updateBatchSchema>;
export type CreateRouteInput = z.infer<typeof createRouteSchema>;
export type UpdateRouteInput = z.infer<typeof updateRouteSchema>;
export type DeliverStopInput = z.infer<typeof deliverStopSchema>;
export type FailStopInput = z.infer<typeof failStopSchema>;
export type ResolveExceptionInput = z.infer<typeof resolveExceptionSchema>;
export type RescheduleInput = z.infer<typeof rescheduleSchema>;
export type CreateOperatorInput = z.infer<typeof createOperatorSchema>;
export type UpdateOperatorInput = z.infer<typeof updateOperatorSchema>;
