import { EarningRule } from '../admin/admin-workforce.models';
import { pickerConfig } from './picker.config';

/** Fixed monthly picker salary. OT is paid on top of this, from the active Overtime rule. */
export const PICKER_FIXED_SALARY = 13_000;
const STANDARD_DAYS = 26;
const STANDARD_SHIFT_HOURS = pickerConfig.defaultShiftMinutes / 60;

const FIXED_SALARY_RULE = {
  name: 'Fixed monthly salary',
  appliesTo: 'Picker' as const,
  component: 'Fixed salary',
  condition: 'Every calendar month',
  amount: '₹13,000',
  scope: 'Global',
  version: 'v1',
  statusLabel: 'Active',
  statusTone: 'green',
  seedKey: 'picker-fixed-salary',
};

const OVERTIME_RULE = {
  name: 'Overtime',
  appliesTo: 'Picker' as const,
  component: 'Overtime',
  condition: 'Minutes worked beyond the scheduled shift',
  amount: '1.5x',
  scope: 'Global',
  version: 'v1',
  statusLabel: 'Active',
  statusTone: 'green',
  seedKey: 'picker-overtime',
};

export interface PickerPayPolicy {
  salary: number;
  otMultiplier: number;
  /** Set when the OT rule is a rupee rate instead of a multiplier. */
  otPerHour: number | null;
  salaryRule: string;
  otRule: string;
  otAmountLabel: string;
}

function rupeeValue(amount: string): number | null {
  const match = amount.replace(/,/g, '').match(/₹\s*([\d.]+)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function multiplierValue(amount: string): number | null {
  const match = amount.match(/([\d.]+)\s*x/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function perHourValue(amount: string): number | null {
  if (!/per\s*hour|\/\s*hr|\/\s*h\b/i.test(amount)) return null;
  return rupeeValue(amount);
}

async function ensureSeedRule(seed: typeof FIXED_SALARY_RULE): Promise<void> {
  const matches = await EarningRule.find({
    appliesTo: 'Picker',
    component: seed.component,
    name: seed.name,
  }).sort({ createdAt: 1 });
  if (matches.length > 1) {
    await EarningRule.deleteMany({ _id: { $in: matches.slice(1).map((rule) => rule._id) } });
  }
  const keeper = matches[0];
  if (keeper) {
    if (keeper.seedKey !== seed.seedKey) {
      keeper.seedKey = seed.seedKey;
      await keeper.save();
    }
    return;
  }
  try {
    await EarningRule.create(seed);
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 11000) throw error;
  }
}

export async function ensurePickerPayRules(): Promise<void> {
  await ensureSeedRule(FIXED_SALARY_RULE);
  await ensureSeedRule(OVERTIME_RULE);
}

export async function loadPickerPayPolicy(): Promise<PickerPayPolicy> {
  await ensurePickerPayRules();
  const rules = await EarningRule.find({ appliesTo: 'Picker', statusLabel: 'Active' })
    .sort({ createdAt: -1 })
    .lean();
  const salaryRule = rules.find((rule) => rule.component === 'Fixed salary');
  const otRule = rules.find((rule) => rule.component === 'Overtime');
  const salary = salaryRule ? rupeeValue(salaryRule.amount) ?? PICKER_FIXED_SALARY : PICKER_FIXED_SALARY;
  const otPerHour = otRule ? perHourValue(otRule.amount) : null;
  const otMultiplier = otRule ? multiplierValue(otRule.amount) ?? pickerConfig.overtimeMultiplier : pickerConfig.overtimeMultiplier;
  return {
    salary,
    otMultiplier,
    otPerHour,
    salaryRule: salaryRule?.name ?? FIXED_SALARY_RULE.name,
    otRule: otRule?.name ?? OVERTIME_RULE.name,
    otAmountLabel: otRule?.amount ?? OVERTIME_RULE.amount,
  };
}

export function impliedHourlyRate(salary: number): number {
  const hours = STANDARD_DAYS * STANDARD_SHIFT_HOURS;
  return hours > 0 ? salary / hours : 0;
}

export function otPayForMinutes(policy: PickerPayPolicy, overtimeMinutes: number): number {
  const hours = Math.max(0, overtimeMinutes) / 60;
  if (hours === 0) return 0;
  if (policy.otPerHour != null) return Math.round(hours * policy.otPerHour);
  return Math.round(hours * impliedHourlyRate(policy.salary) * policy.otMultiplier);
}

export function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}
