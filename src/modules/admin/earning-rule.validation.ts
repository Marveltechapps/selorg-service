import { z } from 'zod';

export const PICKER_COMPONENTS = ['Fixed salary', 'Overtime', 'Incentive', 'Deduction'] as const;

const text = (label: string, min: number, max: number) =>
  z
    .string({ required_error: `${label} is required` })
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} can be at most ${max} characters`);

function numberIn(amount: string, re: RegExp): number | null {
  const match = amount.replace(/,/g, '').match(re);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}
const rupees = (amount: string) => numberIn(amount, /₹\s*([\d.]+)/);
const multiplier = (amount: string) => numberIn(amount, /([\d.]+)\s*x\b/i);
const percent = (amount: string) => numberIn(amount, /([\d.]+)\s*%/);

/** Error message when `amount` is not something payroll can read for this component; null when valid. */
export function amountProblem(appliesTo: string, component: string, amount: string): string | null {
  if (appliesTo === 'Picker' && component === 'Fixed salary') {
    const value = rupees(amount);
    return value != null && value >= 1000 && value <= 500000 ? null : 'Fixed salary must be a rupee amount between ₹1,000 and ₹5,00,000, e.g. ₹13,000';
  }
  if (appliesTo === 'Picker' && component === 'Overtime') {
    const x = multiplier(amount);
    if (x != null) return x >= 1 && x <= 5 ? null : 'Overtime multiplier must be between 1x and 5x';
    const perHour = /per\s*hour|\/\s*hr|\/\s*h\b/i.test(amount) ? rupees(amount) : null;
    return perHour != null && perHour > 0 && perHour <= 5000 ? null : 'Overtime must be a multiplier like 1.5x or a rate like ₹75 per hour';
  }
  const value = rupees(amount) ?? multiplier(amount) ?? percent(amount);
  return value != null && value > 0 ? null : 'Amount must include a value, e.g. ₹32, ₹6 per km, 1.5x or 10%';
}

const ruleFields = {
  name: text('Rule name', 3, 80),
  appliesTo: z.enum(['Rider', 'Picker'], { errorMap: () => ({ message: 'Applies to must be Rider or Picker' }) }),
  component: text('Component', 2, 60),
  condition: text('Condition', 3, 200),
  amount: text('Amount', 1, 60),
  scope: text('Scope', 2, 60).default('Global'),
};

type RuleShape = { appliesTo?: string; component?: string; amount?: string };

function checkRule(rule: RuleShape, ctx: z.RefinementCtx) {
  if (rule.appliesTo === 'Picker' && rule.component && !(PICKER_COMPONENTS as readonly string[]).includes(rule.component)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['component'], message: `Picker component must be one of: ${PICKER_COMPONENTS.join(', ')}` });
  }
  if (rule.appliesTo && rule.component && rule.amount) {
    const problem = amountProblem(rule.appliesTo, rule.component, rule.amount);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: problem });
  }
}

export const createEarningRuleSchema = z.object(ruleFields).strict().superRefine(checkRule);
export type CreateEarningRuleInput = z.infer<typeof createEarningRuleSchema>;

export const updateEarningRuleSchema = z
  .object({
    name: ruleFields.name.optional(),
    appliesTo: ruleFields.appliesTo.optional(),
    component: ruleFields.component.optional(),
    condition: ruleFields.condition.optional(),
    amount: ruleFields.amount.optional(),
    scope: text('Scope', 2, 60).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Change at least one field');
export type UpdateEarningRuleInput = z.infer<typeof updateEarningRuleSchema>;

/** Validates the rule as it would look after applying `patch`. */
export const mergedRuleSchema = z.object({}).passthrough().superRefine((v, ctx) => checkRule(v as RuleShape, ctx));

export const ruleIdParamsSchema = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid rule id') });
