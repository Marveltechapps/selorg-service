import { z } from 'zod';

/** Identity / scope / audit fields that must never be client-writable on warehouse updates. */
export const WAREHOUSE_IMMUTABLE_FIELDS = [
  'warehouseKey',
  'id',
  '_id',
  'createdAt',
  'createdBy',
  'updatedAt',
  '__v',
] as const;

const immutableKeySet = new Set<string>(WAREHOUSE_IMMUTABLE_FIELDS);

/** Defence-in-depth: strip immutable keys even if validation was bypassed. */
export function stripImmutableWarehouseFields<T extends Record<string, unknown>>(body: T | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (!immutableKeySet.has(k)) out[k] = v;
  }
  return out;
}

const optStr = z.string().optional();
const optNum = z.number().optional();
const optBool = z.boolean().optional();
const optDate = z.coerce.date().optional();

export const patchDeviceSchema = z
  .object({
    name: optStr,
    type: z.enum(['forklift', 'hsd-device', 'pallet-jack', 'crane', 'conveyor', 'other']).optional(),
    serialNumber: optStr,
    status: z.enum(['active', 'maintenance', 'offline', 'broken', 'idle']).optional(),
    lastMaintenance: optDate,
    nextMaintenance: optDate,
    assignedTo: optStr,
    operator: optStr,
    zone: optStr,
    issue: optStr,
    batteryLevel: optNum,
    location: optStr,
  })
  .strict();

export const updateDockSchema = z
  .object({
    name: optStr,
    status: z.enum(['active', 'empty', 'offline']).optional(),
    truck: optStr,
    vendor: optStr,
    eta: optStr,
    grnId: optStr,
  })
  .strict();

const cycleCountItemSchema = z.object({
  sku: z.string(),
  productName: z.string(),
  expected: z.number(),
  counted: z.number(),
  discrepancy: z.number(),
  location: z.string(),
});

export const updateCycleCountSchema = z
  .object({
    zone: optStr,
    assignedTo: optStr,
    scheduledDate: optDate,
    status: z.enum(['scheduled', 'in-progress', 'completed']).optional(),
    itemsTotal: optNum,
    itemsCounted: optNum,
    discrepancies: optNum,
    items: z.array(cycleCountItemSchema).optional(),
  })
  .strict();

export const updateInspectionSchema = z
  .object({
    batchId: optStr,
    productName: optStr,
    inspector: optStr,
    date: optDate,
    status: z.enum(['pending', 'passed', 'failed']).optional(),
    score: optNum,
    itemsInspected: optNum,
    defectsFound: optNum,
  })
  .strict();

export const updateSampleSchema = z
  .object({
    productName: optStr,
    batchId: optStr,
    testType: optStr,
    result: z.enum(['pass', 'fail', 'pending']).optional(),
    tester: optStr,
    testDate: optDate,
    reportUrl: optStr,
  })
  .strict();

export const updateShiftSchema = z
  .object({
    staffId: optStr,
    staffName: optStr,
    date: optDate,
    startTime: optStr,
    endTime: optStr,
    status: z.enum(['scheduled', 'active', 'completed', 'absent', 'late']).optional(),
    checkInTime: z.union([z.string(), z.null()]).optional(),
    checkOutTime: z.union([z.string(), z.null()]).optional(),
    hub: optStr,
    isPeakHour: optBool,
    overtimeMinutes: optNum,
  })
  .strict();
