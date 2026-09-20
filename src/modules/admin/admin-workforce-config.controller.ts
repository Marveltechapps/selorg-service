import { Request, Response, NextFunction } from 'express';
import { EarningRule, ShiftTemplate } from './admin-workforce.models';

const DEFAULT_EARNING_RULES = [
  { name: 'Base delivery', appliesTo: 'Rider', component: 'Base order earning', condition: 'Every completed delivery', amount: '₹32', scope: 'Global', version: 'v4', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Distance slab', appliesTo: 'Rider', component: 'Distance component', condition: 'Distance over 3 km', amount: '₹6 per km', scope: 'Bengaluru', version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Peak hour', appliesTo: 'Rider', component: 'Peak incentive', condition: '18:00–21:00', amount: '₹15 per order', scope: 'Global', version: 'v3', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Late penalty', appliesTo: 'Rider', component: 'Deduction', condition: 'Delivery over promise by 10 min', amount: '₹10', scope: 'Global', version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Base pick', appliesTo: 'Picker', component: 'Base order earning', condition: 'Every completed pick', amount: '₹15', scope: 'Global', version: 'v5', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Item component', appliesTo: 'Picker', component: 'Item component', condition: 'Over 20 items in an order', amount: '₹0.50 per item', scope: 'Global', version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Accuracy bonus', appliesTo: 'Picker', component: 'Performance incentive', condition: 'Accuracy above 98%', amount: '₹400 per week', scope: 'Global', version: 'v3', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift completion', appliesTo: 'Picker', component: 'Bonus', condition: 'Full shift completed', amount: '₹120', scope: 'DS-02 Koramangala', version: 'v1', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Mis-pick deduction', appliesTo: 'Picker', component: 'Deduction', condition: 'Wrong item scanned', amount: '₹20', scope: 'Global', version: 'v1', statusLabel: 'Active', statusTone: 'green' },
];

const DEFAULT_SHIFT_TEMPLATES = [
  { name: 'Shift 1 · Early', appliesTo: 'Picker', hours: '06:00 – 14:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '8 per store', scope: 'All dark stores', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift 2 · Peak', appliesTo: 'Picker', hours: '14:00 – 22:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '12 per store', scope: 'All dark stores', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift 3 · Night', appliesTo: 'Picker', hours: '22:00 – 06:00', days: 'Mon–Sun', breakTime: '45 min', headcountTarget: '4 per store', scope: 'DS-01, DS-02', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Rider Day', appliesTo: 'Rider', hours: '08:00 – 16:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '24 per city', scope: 'Bengaluru', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Rider Evening', appliesTo: 'Rider', hours: '16:00 – 00:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '30 per city', scope: 'Bengaluru', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Weekend Surge', appliesTo: 'Rider', hours: '11:00 – 21:00', days: 'Sat–Sun', breakTime: '45 min', headcountTarget: '12 per city', scope: 'Bengaluru', statusLabel: 'Draft', statusTone: 'grey' },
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

function toShiftShape(t: any) {
  return {
    id: String(t._id),
    name: t.name,
    appliesTo: t.appliesTo,
    hours: t.hours,
    days: t.days,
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
      rules = await EarningRule.find().sort({ createdAt: -1 }).lean();
    }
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
    let templates = await ShiftTemplate.find().sort({ createdAt: -1 }).lean();
    if (templates.length === 0) {
      await ShiftTemplate.insertMany(DEFAULT_SHIFT_TEMPLATES);
      templates = await ShiftTemplate.find().sort({ createdAt: -1 }).lean();
    }
    res.json({ success: true, data: templates.map(toShiftShape) });
  } catch (err) { next(err); }
}

export async function createShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, appliesTo, hours, days, breakTime, headcountTarget, scope } = req.body;
    const template = await ShiftTemplate.create({
      name, appliesTo, hours, days,
      breakTime: breakTime ?? '30 min',
      headcountTarget,
      scope: scope ?? 'All dark stores',
      statusLabel: 'Draft',
      statusTone: 'grey',
    });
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
    const updated = await ShiftTemplate.findByIdAndUpdate(
      req.params.id,
      { $set: fields },
      { new: true }
    ).lean();
    if (!updated) { res.status(404).json({ success: false, message: 'Template not found' }); return; }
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
    res.json({ success: true });
  } catch (err) { next(err); }
}
