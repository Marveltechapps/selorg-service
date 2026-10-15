import { z } from 'zod';
import {
  AD_SCOPES,
  AD_TYPES,
  AREA_STATUSES,
  EMPLOYEE_STATUSES,
  INCENTIVE_METRICS,
  INCENTIVE_PERIODS,
  INCENTIVE_TYPES,
  PAYMENT_METHODS,
  SAMPLE_SOURCES,
} from './stall-network.models';
import { STALL_DAYS } from '../stall-managers/stall.model';

const objectId = (what: string) => z.string({ required_error: `Choose ${what}` }).trim().regex(/^[a-f\d]{24}$/i, `Choose ${what}`);
const name = (what: string, max = 60) =>
  z.string({ required_error: `${what} is required` }).trim().min(2, `${what} must be at least 2 characters`).max(max, `${what} must be ${max} characters or fewer`);
const note = z.string().trim().max(300, 'Note must be 300 characters or fewer').optional();
const hhmm = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour time, e.g. 09:30');
const isoDate = z
  .string({ required_error: 'Date is required' })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-10-06')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
const phone = z.string({ required_error: 'Mobile number is required' }).trim().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number');
const email = z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid email')]).optional();
const salary = z.coerce
  .number({ invalid_type_error: 'Fixed salary must be a number' })
  .int('Fixed salary must be whole rupees')
  .min(8000, 'Fixed salary must be at least ₹8,000')
  .max(100000, 'Fixed salary must be at most ₹1,00,000');

export const idParamsSchema = z.object({ id: objectId('a record') });

// ─── Areas ───────────────────────────────────────────────────────────────────

const targetStalls = z.coerce
  .number({ invalid_type_error: 'Target stalls must be a number' })
  .int('Target stalls must be a whole number')
  .refine((v) => v === 9, 'Each main dark store has exactly 9 container stores');

export const createAreaSchema = z
  .object({ name: name('Area name'), darkStoreId: objectId('the main dark store'), targetStalls: targetStalls.default(9), notes: note })
  .strict();

export const updateAreaSchema = z
  .object({
    name: name('Area name').optional(),
    darkStoreId: objectId('the main dark store').optional(),
    targetStalls: targetStalls.optional(),
    status: z.enum(AREA_STATUSES, { errorMap: () => ({ message: 'Choose a valid status' }) }).optional(),
    notes: note,
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Change at least one field');

// ─── Stalls ──────────────────────────────────────────────────────────────────

const stallCore = {
  name: name('Stall name', 80),
  address: z.string({ required_error: 'Location is required' }).trim().min(5, 'Location must be at least 5 characters').max(200, 'Location must be 200 characters or fewer'),
  openTime: hhmm,
  closeTime: hhmm,
  days: z.enum(STALL_DAYS, { errorMap: () => ({ message: 'Choose the operating days' }) }),
};
const hoursOk = (v: { openTime?: string; closeTime?: string }) => !v.openTime || !v.closeTime || v.openTime < v.closeTime;
const hoursMsg = { message: 'Closing time must be after opening time', path: ['closeTime'] };

export const createStallSchema = z
  .object({
    areaId: objectId('an area'),
    ...stallCore,
    status: z.enum(['planned', 'setup_pending', 'active'], { errorMap: () => ({ message: 'New stalls start as planned, setup pending or active' }) }).default('setup_pending'),
  })
  .strict()
  .refine(hoursOk, hoursMsg);

export const updateStallSchema = z
  .object({
    name: stallCore.name.optional(),
    address: stallCore.address.optional(),
    openTime: hhmm.optional(),
    closeTime: hhmm.optional(),
    days: stallCore.days.optional(),
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine(hoursOk, hoursMsg)
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Change at least one field');

export const stallStatusSchema = z
  .object({
    status: z.enum(['planned', 'setup_pending', 'active', 'temporarily_closed', 'maintenance'], {
      errorMap: () => ({ message: 'Choose a status (use Deactivate to retire a stall)' }),
    }),
    reason: z.string({ required_error: 'Give a reason' }).trim().min(3, 'Give a reason (at least 3 characters)').max(200),
    until: isoDate.optional(),
  })
  .strict();

export const DEACTIVATION_REASONS = ['site_lost', 'low_conversion', 'area_restructure', 'permit_revoked', 'replaced'] as const;
export const deactivateStallSchema = z
  .object({
    reason: z.enum(DEACTIVATION_REASONS, { errorMap: () => ({ message: 'Choose why the stall is being deactivated' }) }),
    staffAction: z.enum(['unassign', 'reassign', 'exit'], { errorMap: () => ({ message: 'Choose what happens to the stall employee' }) }),
    targetStallId: objectId('the stall to move the employee to').optional(),
    note: z.string({ required_error: 'Add a note' }).trim().min(5, 'Add a note (at least 5 characters)').max(300),
  })
  .strict()
  .refine((v) => v.staffAction !== 'reassign' || !!v.targetStallId, { message: 'Choose the stall to move the employee to', path: ['targetStallId'] });

// ─── Employees ───────────────────────────────────────────────────────────────

export const createEmployeeSchema = z
  .object({
    name: name('Employee name'),
    phone,
    email,
    areaId: objectId('an area'),
    fixedSalary: salary,
    joinedOn: isoDate,
    stallId: objectId('a stall').optional(),
  })
  .strict();

export const updateEmployeeSchema = z
  .object({
    name: name('Employee name').optional(),
    phone: phone.optional(),
    email,
    areaId: objectId('an area').optional(),
    fixedSalary: salary.optional(),
    joinedOn: isoDate.optional(),
    status: z.enum(['active', 'on_leave', 'suspended', 'exited'] as const, { errorMap: () => ({ message: 'Choose a valid status' }) }).optional(),
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Change at least one field');

export const assignEmployeeSchema = z.object({ stallId: objectId('a stall'), note }).strict();

// ─── Conversions ─────────────────────────────────────────────────────────────

export const CONVERSION_TABS = ['all', 'today', 'completed', 'dropped', 'registered_no_order'] as const;

export const createConversionSchema = z
  .object({
    stallId: objectId('the stall'),
    customerName: name('Customer name'),
    phone,
    locality: z.string({ required_error: 'Locality is required' }).trim().min(2, 'Locality must be at least 2 characters').max(80, 'Locality must be 80 characters or fewer'),
    appDownloaded: z.boolean({ required_error: 'Say whether the app was downloaded' }),
    registered: z.boolean().default(false),
    orderPlaced: z.boolean().default(false),
    notes: note,
  })
  .strict()
  .refine((v) => !v.registered || v.appDownloaded, { message: 'A customer can only register after downloading the app', path: ['registered'] })
  .refine((v) => !v.orderPlaced || v.registered, { message: 'A first order needs a registered customer', path: ['orderPlaced'] });

export const conversionQuerySchema = z.object({
  tab: z.enum(CONVERSION_TABS).default('all'),
  q: z.string().trim().max(80).optional(),
  areaId: z.string().trim().regex(/^[a-f\d]{24}$/i).optional(),
  stallId: z.string().trim().regex(/^[a-f\d]{24}$/i).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(5).max(100).default(25),
});

// ─── Advertisements ──────────────────────────────────────────────────────────

const adCore = {
  title: name('Ad title', 80),
  type: z.enum(AD_TYPES, { errorMap: () => ({ message: 'Choose the ad type' }) }),
  campaign: name('Campaign', 60),
  creative: z.string().trim().max(200, 'Creative reference must be 200 characters or fewer').optional(),
  scope: z.enum(AD_SCOPES, { errorMap: () => ({ message: 'Choose where the ad runs' }) }),
  areaIds: z.array(objectId('an area')).max(50).default([]),
  stallIds: z.array(objectId('a stall')).max(200).default([]),
  startDate: isoDate,
  endDate: isoDate,
  budget: z.coerce
    .number({ invalid_type_error: 'Budget must be a number' })
    .int('Budget must be whole rupees')
    .min(0, 'Budget can’t be negative')
    .max(10_00_000, 'Budget must be at most ₹10,00,000')
    .default(0),
};
type AdShape = { scope?: string; areaIds?: string[]; stallIds?: string[]; startDate?: string; endDate?: string };
const adWindowOk = (v: AdShape) => !v.startDate || !v.endDate || v.startDate <= v.endDate;
const adTargetOk = (v: AdShape) =>
  (v.scope !== 'areas' || (v.areaIds?.length ?? 0) > 0) && (v.scope !== 'stalls' || (v.stallIds?.length ?? 0) > 0);
const adTargetMsg = { message: 'Pick at least one area or stall for this scope', path: ['scope'] };
const adWindowMsg = { message: 'End date must be on or after the start date', path: ['endDate'] };

export const createAdSchema = z.object(adCore).strict().refine(adWindowOk, adWindowMsg).refine(adTargetOk, adTargetMsg);

export const updateAdSchema = z
  .object({
    title: adCore.title.optional(),
    type: adCore.type.optional(),
    campaign: adCore.campaign.optional(),
    creative: adCore.creative,
    scope: adCore.scope.optional(),
    areaIds: z.array(objectId('an area')).max(50).optional(),
    stallIds: z.array(objectId('a stall')).max(200).optional(),
    startDate: isoDate.optional(),
    endDate: isoDate.optional(),
    budget: adCore.budget.optional(),
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine(adWindowOk, adWindowMsg)
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt'), 'Change at least one field');

export const AD_END_REASONS = ['budget_met', 'target_achieved', 'low_roi', 'replaced'] as const;
export const endAdSchema = z
  .object({
    reason: z.enum(AD_END_REASONS, { errorMap: () => ({ message: 'Choose why the campaign is ending' }) }),
    note: z.string({ required_error: 'Add a note' }).trim().min(5, 'Add a note (at least 5 characters)').max(300),
  })
  .strict();

export const adQuerySchema = z.object({
  tab: z.enum(['all', 'running', 'scheduled', 'draft', 'ended']).default('all'),
  q: z.string().trim().max(80).optional(),
});

// ─── Samples ─────────────────────────────────────────────────────────────────

const qty = (what: string, max = 1000) =>
  z.coerce
    .number({ invalid_type_error: `${what} must be a number` })
    .int(`${what} must be a whole number`)
    .min(1, `${what} must be at least 1`)
    .max(max, `${what} must be at most ${max}`);
const count = (what: string) => z.coerce.number({ invalid_type_error: `${what} must be a number` }).int(`${what} must be a whole number`).min(0, `${what} can’t be negative`).max(100_000);

export const issueSamplesSchema = z
  .object({
    productId: objectId('a product'),
    stallId: objectId('a stall'),
    qty: qty('Quantity'),
    source: z.enum(SAMPLE_SOURCES, { errorMap: () => ({ message: 'Choose where the stock comes from' }) }),
    note,
  })
  .strict();

export const recordDistributionSchema = z
  .object({
    qty: qty('Units handed out'),
    date: isoDate,
    interactions: count('Customers reached').default(0),
    note,
  })
  .strict();

export const reconcileSamplesSchema = z
  .object({
    returned: count('Returned units').default(0),
    wastage: count('Wasted units').default(0),
    note: z.string({ required_error: 'Add a note' }).trim().min(5, 'Add a note (at least 5 characters)').max(300),
  })
  .strict();

export const sampleQuerySchema = z.object({
  tab: z.enum(['all', 'active', 'exhausted', 'reconciled']).default('all'),
  q: z.string().trim().max(80).optional(),
  areaId: z.string().trim().regex(/^[a-f\d]{24}$/i).optional(),
});

export const productOptionsQuerySchema = z.object({ q: z.string().trim().max(80).optional() });

// ─── Incentive rules ─────────────────────────────────────────────────────────

const ruleCore = {
  name: name('Rule name', 80),
  metric: z.enum(INCENTIVE_METRICS, { errorMap: () => ({ message: 'Choose what the rule pays for' }) }),
  type: z.enum(INCENTIVE_TYPES, { errorMap: () => ({ message: 'Choose per-unit or threshold bonus' }) }),
  threshold: z.coerce.number({ invalid_type_error: 'Threshold must be a number' }).int('Threshold must be a whole number').min(1, 'Threshold must be at least 1').max(10_000),
  amount: z.coerce
    .number({ invalid_type_error: 'Reward must be a number' })
    .int('Reward must be whole rupees')
    .min(1, 'Reward must be at least ₹1')
    .max(50_000, 'Reward must be at most ₹50,000'),
  period: z.enum(INCENTIVE_PERIODS, { errorMap: () => ({ message: 'Choose daily or monthly' }) }),
  areaId: z.union([objectId('an area'), z.null()]),
  stallId: z.union([objectId('a stall'), z.null()]),
  effectiveFrom: isoDate,
  effectiveTo: z.union([isoDate, z.null()]),
};
const ruleWindowOk = (v: { effectiveFrom?: string; effectiveTo?: string | null }) => !v.effectiveFrom || !v.effectiveTo || v.effectiveFrom <= v.effectiveTo;
const ruleWindowMsg = { message: 'End date must be on or after the start date', path: ['effectiveTo'] };

export const createRuleSchema = z
  .object({
    ...ruleCore,
    threshold: ruleCore.threshold.default(1),
    period: ruleCore.period.default('monthly'),
    areaId: ruleCore.areaId.default(null),
    stallId: ruleCore.stallId.default(null),
    effectiveTo: ruleCore.effectiveTo.default(null),
  })
  .strict()
  .refine(ruleWindowOk, ruleWindowMsg);

export const updateRuleSchema = z
  .object({
    name: ruleCore.name.optional(),
    metric: ruleCore.metric.optional(),
    type: ruleCore.type.optional(),
    threshold: ruleCore.threshold.optional(),
    amount: ruleCore.amount.optional(),
    period: ruleCore.period.optional(),
    areaId: ruleCore.areaId.optional(),
    stallId: ruleCore.stallId.optional(),
    effectiveFrom: ruleCore.effectiveFrom.optional(),
    effectiveTo: ruleCore.effectiveTo.optional(),
    changeNote: z.string().trim().max(300).optional(),
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine(ruleWindowOk, ruleWindowMsg)
  .refine((v) => Object.keys(v).some((k) => k !== 'updatedAt' && k !== 'changeNote'), 'Change at least one field');

export const expireRuleSchema = z
  .object({ note: z.string({ required_error: 'Add a note' }).trim().min(5, 'Add a note (at least 5 characters)').max(300) })
  .strict();

export const ruleQuerySchema = z.object({
  tab: z.enum(['all', 'active', 'draft', 'expired']).default('all'),
  q: z.string().trim().max(80).optional(),
});

// ─── Earnings ────────────────────────────────────────────────────────────────

const period = z
  .string({ required_error: 'Choose a month' })
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-10');
const reason = (what: string) => z.string({ required_error: `Add ${what}` }).trim().min(5, `Add ${what} (at least 5 characters)`).max(300);

export const EARNING_TABS = ['all', 'pending', 'approved', 'on_hold', 'paid'] as const;
export const EARNING_SORTS = ['code', 'employeeName', 'fixedSalary', 'incentiveTotal', 'total', 'status'] as const;

export const earningQuerySchema = z.object({
  period: period.optional(),
  tab: z.enum(EARNING_TABS).default('all'),
  q: z.string().trim().max(80).optional(),
  areaId: z.string().trim().regex(/^[a-f\d]{24}$/i).optional(),
  sort: z.enum(EARNING_SORTS).default('code'),
  dir: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(5).max(100).default(25),
});

export const calculateEarningsSchema = z.object({ period }).strict();

export const adjustEarningSchema = z
  .object({
    deduction: z.coerce
      .number({ invalid_type_error: 'Deduction must be a number' })
      .int('Deduction must be whole rupees')
      .min(0, 'Deduction can’t be negative')
      .max(100_000),
    note: reason('a reason for the deduction'),
    updatedAt: z.string().optional(),
  })
  .strict();

export const approveEarningSchema = z.object({ updatedAt: z.string().optional() }).strict();
export const holdEarningSchema = z.object({ reason: reason('a reason for the hold'), updatedAt: z.string().optional() }).strict();

export const payEarningSchema = z
  .object({
    paidOn: isoDate,
    method: z.enum(PAYMENT_METHODS, { errorMap: () => ({ message: 'Choose how it was paid' }) }),
    reference: z.string().trim().max(60, 'Reference must be 60 characters or fewer').default(''),
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine((v) => v.method === 'cash' || v.reference.length >= 4, { message: 'Enter the UTR / transaction reference', path: ['reference'] });

export const listQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  status: z.string().trim().max(30).optional(),
  areaId: z.string().trim().regex(/^[a-f\d]{24}$/i).optional(),
});

export { EMPLOYEE_STATUSES };
