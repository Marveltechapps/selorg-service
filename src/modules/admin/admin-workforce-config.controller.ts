import { Request, Response, NextFunction } from 'express';
import { EarningRule, ShiftTemplate } from './admin-workforce.models';
import { ensurePickerPayRules } from '../picker/picker.pay';
import { syncTemplateSlotsById, deleteTemplateSlots } from '../picker/picker.shift-template.sync';

const DEFAULT_EARNING_RULES = [
  { name: 'Base delivery', appliesTo: 'Rider', component: 'Base order earning', condition: 'Every completed delivery', amount: '₹32', scope: 'Global', version: 'v4', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Distance slab', appliesTo: 'Rider', component: 'Distance component', condition: 'Distance over 3 km', amount: '₹6 per km', scope: 'Bengaluru', version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Peak hour', appliesTo: 'Rider', component: 'Peak incentive', condition: '18:00–21:00', amount: '₹15 per order', scope: 'Global', version: 'v3', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Late penalty', appliesTo: 'Rider', component: 'Deduction', condition: 'Delivery over promise by 10 min', amount: '₹10', scope: 'Global', version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Fixed monthly salary', appliesTo: 'Picker', component: 'Fixed salary', condition: 'Every calendar month', amount: '₹13,000', scope: 'Global', version: 'v1', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Overtime', appliesTo: 'Picker', component: 'Overtime', condition: 'Minutes worked beyond the scheduled shift', amount: '1.5x', scope: 'Global', version: 'v1', statusLabel: 'Active', statusTone: 'green' },
];

const DEFAULT_SHIFT_TEMPLATES = [
  { name: 'Shift 1 · Early', appliesTo: 'Picker', hours: '06:00 – 14:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '8 per store', scope: 'All dark stores', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift 2 · Peak', appliesTo: 'Picker', hours: '14:00 – 22:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '12 per store', scope: 'All dark stores', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift 3 · Night', appliesTo: 'Picker', hours: '22:00 – 06:00', days: 'Mon–Sun', breakTime: '45 min', headcountTarget: '4 per store', scope: 'DS-01, DS-02', statusLabel: 'Active', statusTone: 'green' },
];

// ─── helpers ──────────────────────────────────────────────────────────────────

function toRuleShape(r: any) {
  return {
    id: String(r._id),
    name: r.name,
    appliesTo: r.appliesTo,
    component: r.component,
    condition: r.condition,
    amount: r.amount,
    scope: r.scope,
    version: r.version,
    status: { label: r.statusLabel, tone: r.statusTone },
    conflictWith: r.conflictWith ?? undefined,
  };
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEMPLATE_DATES = 90;

/** Distinct, sorted `YYYY-MM-DD` keys; null when the input is not a list of valid dates. */
function normalizeDates(value: unknown): string[] | null {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const keys = [...new Set(value.map((v) => String(v).trim()))];
  if (keys.some((k) => !DATE_KEY.test(k) || Number.isNaN(Date.parse(`${k}T00:00:00Z`)))) return null;
  return keys.sort();
}

function toShiftShape(t: any) {
  return {
    id: String(t._id),
    name: t.name,
    appliesTo: t.appliesTo,
    hours: t.hours,
    days: t.days,
    dates: Array.isArray(t.dates) ? t.dates : [],
    breakTime: t.breakTime,
    headcountTarget: t.headcountTarget,
    scope: t.scope,
    status: { label: t.statusLabel, tone: t.statusTone },
  };
}

// ─── Earning Rules ────────────────────────────────────────────────────────────

export async function listEarningRules(_req: Request, res: Response, next: NextFunction) {
  try {
    let rules = await EarningRule.find().sort({ createdAt: -1 }).lean();
    if (rules.length === 0) {
      await EarningRule.insertMany(DEFAULT_EARNING_RULES);
    }
    await ensurePickerPayRules();
    rules = await EarningRule.find().sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: rules.map(toRuleShape) });
  } catch (err) { next(err); }
}

export async function createEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, appliesTo, component, condition, amount, scope, version } = req.body;
    const rule = await EarningRule.create({
      name, appliesTo, component, condition, amount,
      scope: scope ?? 'Global',
      version: version ?? 'v1',
      statusLabel: 'Active',
      statusTone: 'green',
    });
    res.status(201).json({ success: true, data: toRuleShape(rule) });
  } catch (err) { next(err); }
}

export async function updateEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    const { action, ...fields } = req.body;

    // Map action string → status
    if (action) {
      const statusMap: Record<string, { statusLabel: string; statusTone: string }> = {
        'Submit for approval': { statusLabel: 'Pending approval', statusTone: 'amber' },
        'Approve rule':        { statusLabel: 'Active',           statusTone: 'green' },
        'Schedule rule':       { statusLabel: 'Scheduled',        statusTone: 'blue'  },
        'Resolve conflict':    { statusLabel: 'Active',           statusTone: 'green' },
        'Expire rule':         { statusLabel: 'Expired',          statusTone: 'grey'  },
      };
      const s = statusMap[action as string];
      if (s) {
        Object.assign(fields, s);
        if (action === 'Resolve conflict') fields.conflictWith = null;
      }
    }

    // Flatten status object if sent from frontend
    if (fields.status && typeof fields.status === 'object') {
      fields.statusLabel = fields.status.label;
      fields.statusTone = fields.status.tone;
      delete fields.status;
    }

    const updated = await EarningRule.findByIdAndUpdate(
      req.params.id,
      { $set: fields },
      { new: true }
    ).lean();
    if (!updated) { res.status(404).json({ success: false, message: 'Rule not found' }); return; }
    res.json({ success: true, data: toRuleShape(updated) });
  } catch (err) { next(err); }
}

export async function deleteEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    await EarningRule.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { next(err); }
}

// ─── Shift Templates ──────────────────────────────────────────────────────────

export async function listShiftTemplates(_req: Request, res: Response, next: NextFunction) {
  try {
    await ShiftTemplate.deleteMany({ appliesTo: 'Rider' });
    let templates = await ShiftTemplate.find({ appliesTo: 'Picker' }).sort({ createdAt: -1 }).lean();
    if (templates.length === 0) {
      await ShiftTemplate.insertMany(DEFAULT_SHIFT_TEMPLATES);
      templates = await ShiftTemplate.find({ appliesTo: 'Picker' }).sort({ createdAt: -1 }).lean();
    }
    res.json({ success: true, data: templates.map(toShiftShape) });
  } catch (err) { next(err); }
}

export async function createShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, hours, days, breakTime, headcountTarget, scope } = req.body;
    if (req.body.appliesTo === 'Rider') {
      res.status(400).json({ success: false, message: 'Riders do not use shift templates. They work while the store is open.' });
      return;
    }
    const dates = normalizeDates(req.body.dates);
    if (!dates || dates.length > MAX_TEMPLATE_DATES) {
      res.status(400).json({ success: false, message: `Dates must be up to ${MAX_TEMPLATE_DATES} days in YYYY-MM-DD format.` });
      return;
    }
    const template = await ShiftTemplate.create({
      name, appliesTo: 'Picker', hours, dates,
      days: dates.length > 0 ? 'Selected dates' : days,
      breakTime: breakTime ?? '30 min',
      headcountTarget,
      scope: scope ?? 'All dark stores',
      statusLabel: req.body.statusLabel === 'Active' ? 'Active' : 'Draft',
      statusTone: req.body.statusLabel === 'Active' ? 'green' : 'grey',
    });
    if (template.statusLabel === 'Active') await syncTemplateSlotsById(String(template._id));
    res.status(201).json({ success: true, data: toShiftShape(template) });
  } catch (err) { next(err); }
}

export async function updateShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const fields: Record<string, unknown> = { ...req.body };
    if (fields.status && typeof fields.status === 'object') {
      const s = fields.status as { label: string; tone: string };
      fields.statusLabel = s.label;
      fields.statusTone = s.tone;
      delete fields.status;
    }
    if ('dates' in fields) {
      const dates = normalizeDates(fields.dates);
      if (!dates || dates.length > MAX_TEMPLATE_DATES) {
        res.status(400).json({ success: false, message: `Dates must be up to ${MAX_TEMPLATE_DATES} days in YYYY-MM-DD format.` });
        return;
      }
      fields.dates = dates;
      if (dates.length > 0) fields.days = 'Selected dates';
    }
    const updated = await ShiftTemplate.findByIdAndUpdate(
      req.params.id,
      { $set: fields },
      { new: true }
    ).lean();
    if (!updated) { res.status(404).json({ success: false, message: 'Template not found' }); return; }
    await syncTemplateSlotsById(String(updated._id));
    res.json({ success: true, data: toShiftShape(updated) });
  } catch (err) { next(err); }
}

export async function activateShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const updated = await ShiftTemplate.findByIdAndUpdate(
      req.params.id,
      { $set: { statusLabel: 'Active', statusTone: 'green' } },
      { new: true }
    ).lean();
    if (!updated) { res.status(404).json({ success: false, message: 'Template not found' }); return; }
    await syncTemplateSlotsById(String(updated._id));
    res.json({ success: true, data: toShiftShape(updated) });
  } catch (err) { next(err); }
}

export async function duplicateShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const source = await ShiftTemplate.findById(req.params.id).lean();
    if (!source) { res.status(404).json({ success: false, message: 'Template not found' }); return; }
    const { _id, createdAt, updatedAt, ...rest } = source as any;
    const copy = await ShiftTemplate.create({
      ...rest,
      name: `${source.name} (copy)`,
      statusLabel: 'Draft',
      statusTone: 'grey',
    });
    res.status(201).json({ success: true, data: toShiftShape(copy) });
  } catch (err) { next(err); }
}

export async function deleteShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    await ShiftTemplate.findByIdAndDelete(req.params.id);
    await deleteTemplateSlots(req.params.id);
    res.json({ success: true });
  } catch (err) { next(err); }
}
