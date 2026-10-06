import { z } from 'zod';

export const ESCALATION_TARGETS = {
  ops_lead: 'Ops lead',
  store_manager: 'Store manager',
  delivery_lead: 'Delivery lead',
  finance: 'Finance',
  leadership: 'Leadership',
} as const;

export const RESOLUTION_CODES = {
  retried: 'Payment retried',
  refunded: 'Refund issued',
  reassigned: 'Picker / rider reassigned',
  completed: 'Order completed',
  customer_contacted: 'Customer contacted',
  false_alarm: 'False alarm',
  other: 'Other',
} as const;

export type EscalationTarget = keyof typeof ESCALATION_TARGETS;
export type ResolutionCode = keyof typeof RESOLUTION_CODES;

const keys = <T extends Record<string, string>>(o: T) => Object.keys(o) as [keyof T & string, ...Array<keyof T & string>];

export const exceptionIdParamsSchema = z.object({
  id: z
    .string({ required_error: 'Exception id is required' })
    .trim()
    .min(1, 'Exception id is required')
    .max(120, 'Exception id is too long')
    .regex(/^[\w:.-]+$/, 'Exception id is not valid'),
});

export const acknowledgeExceptionSchema = z
  .object({ note: z.string().trim().max(300, 'Note must be 300 characters or fewer').optional() })
  .strict();

export const assignExceptionSchema = z
  .object({
    ownerId: z
      .string({ required_error: 'Choose an owner' })
      .regex(/^[a-f\d]{24}$/i, 'Choose an owner from the list'),
  })
  .strict();

export const resolveExceptionSchema = z
  .object({
    resolution: z.enum(keys(RESOLUTION_CODES), { errorMap: () => ({ message: 'Choose how it was resolved' }) }),
    note: z
      .string({ required_error: 'Describe what was done' })
      .trim()
      .min(5, 'Describe what was done (at least 5 characters)')
      .max(500, 'Resolution note must be 500 characters or fewer'),
  })
  .strict();

export const escalateExceptionSchema = z
  .object({
    escalateTo: z.enum(keys(ESCALATION_TARGETS), { errorMap: () => ({ message: 'Choose who to escalate to' }) }),
    reason: z
      .string({ required_error: 'Give a reason for escalating' })
      .trim()
      .min(10, 'Give a reason for escalating (at least 10 characters)')
      .max(300, 'Reason must be 300 characters or fewer'),
  })
  .strict();
