import { Request, Response, NextFunction } from 'express';
import { EarningRule, ShiftTemplate } from './admin-workforce.models';
import { ensurePickerPayRules } from '../picker/picker.pay';
import { syncTemplateSlotsById, deleteTemplateSlots, hubsForScope, templateImpact } from '../picker/picker.shift-template.sync';
import { hubDateKey } from '../picker/picker.format';
import { createShiftTemplateSchema, shiftMinutes, templateIdParamsSchema, updateShiftTemplateSchema } from './shift-template.validation';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import { parseOrThrow } from './worker-approval.service';
import { createEarningRuleSchema, mergedRuleSchema, ruleIdParamsSchema, updateEarningRuleSchema } from './earning-rule.validation';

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
    builtIn: Boolean(r.seedKey),
  };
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

const RULE_FIELDS = ['name', 'appliesTo', 'component', 'condition', 'amount', 'scope'] as const;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function assertUniqueRuleName(appliesTo: string, name: string, excludeId?: string) {
  const clash = await EarningRule.findOne({
    appliesTo,
    name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' },
    statusLabel: { $ne: 'Expired' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).select('_id').lean();
  if (clash) throw AppError.conflict(`A ${appliesTo.toLowerCase()} rule named "${name}" already exists`);
}

function auditRule(req: Request, action: string, ruleId: string, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'earn-rules',
    action,
    entityType: 'EarningRule',
    entityId: ruleId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details,
  });
}

const nextVersion = (v?: string) => `v${(Number(String(v ?? 'v1').replace(/\D/g, '')) || 1) + 1}`;

export async function createEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    const input = parseOrThrow(createEarningRuleSchema, req.body ?? {});
    await assertUniqueRuleName(input.appliesTo, input.name);
    const rule = await EarningRule.create({ ...input, version: 'v1', statusLabel: 'Active', statusTone: 'green' });
    await auditRule(req, 'earning_rule_create', String(rule._id), { rule: input });
    res.status(201).json({ success: true, data: toRuleShape(rule), message: 'Earning rule created' });
  } catch (err) { next(err); }
}

/** PUT /config/earning-rules/:id — field edits only; status changes use the POST action routes. */
export async function updateEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = parseOrThrow(ruleIdParamsSchema, req.params);
    if (req.body && 'action' in req.body) throw AppError.badRequest('Use POST /config/earning-rules/:id/<action> to change a rule status');
    const patch = parseOrThrow(updateEarningRuleSchema, req.body ?? {});
    const existing = await EarningRule.findById(id).lean();
    if (!existing) throw AppError.notFound('Earning rule', id);
    if (existing.statusLabel === 'Expired') throw AppError.conflict('Expired rules cannot be edited. Create a new rule instead.');
    if (existing.seedKey && ((patch.appliesTo && patch.appliesTo !== existing.appliesTo) || (patch.component && patch.component !== existing.component))) {
      throw AppError.conflict('Payroll depends on this built-in rule. You can change its amount, condition or name, not what it applies to.');
    }

    const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
    for (const field of RULE_FIELDS) {
      const to = patch[field];
      if (to !== undefined && to !== existing[field]) changes.push({ field, from: existing[field], to });
    }
    if (changes.length === 0) {
      res.json({ success: true, data: toRuleShape(existing), message: 'No changes' });
      return;
    }
    const merged = { ...existing, ...patch };
    parseOrThrow(mergedRuleSchema, merged);
    if (patch.name || patch.appliesTo) await assertUniqueRuleName(merged.appliesTo, merged.name, id);

    const version = nextVersion(existing.version);
    const updated = await EarningRule.findOneAndUpdate(
      { _id: id, updatedAt: existing.updatedAt },
      { $set: { ...patch, version } },
      { new: true },
    ).lean();
    if (!updated) throw AppError.conflict('This rule was changed by someone else. Refresh and try again.');
    await auditRule(req, 'earning_rule_update', id, { changes, version: { from: existing.version, to: version } });
    res.json({ success: true, data: toRuleShape(updated), message: 'Earning rule updated' });
  } catch (err) { next(err); }
}

const RULE_STATUS_ALL = ['Active', 'Pending approval', 'Scheduled', 'Draft', 'Expired'];

const RULE_TRANSITIONS: Record<string, { from?: string[]; notFrom?: string[]; to: { statusLabel: string; statusTone: string }; label: string }> = {
  submit: { notFrom: ['Pending approval', 'Expired'], to: { statusLabel: 'Pending approval', statusTone: 'amber' }, label: 'submitted for approval' },
  approve: { from: ['Pending approval'], to: { statusLabel: 'Active', statusTone: 'green' }, label: 'approved' },
  schedule: { from: ['Pending approval'], to: { statusLabel: 'Scheduled', statusTone: 'blue' }, label: 'scheduled' },
  resolve: { notFrom: ['Expired'], to: { statusLabel: 'Active', statusTone: 'green' }, label: 'conflict resolved' },
  expire: { notFrom: ['Expired'], to: { statusLabel: 'Expired', statusTone: 'grey' }, label: 'expired' },
};

/** POST /config/earning-rules/:id/(submit|approve|schedule|resolve|expire) */
export async function transitionEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = parseOrThrow(ruleIdParamsSchema, req.params);
    const step = RULE_TRANSITIONS[req.params.action];
    if (!step) throw AppError.notFound('Rule action', req.params.action);
    const existing = await EarningRule.findById(id).lean();
    if (!existing) throw AppError.notFound('Earning rule', id);
    if (req.params.action === 'resolve' && !existing.conflictWith) throw AppError.conflict('This rule has no conflict to resolve');
    if (existing.seedKey && req.params.action === 'expire') {
      throw AppError.conflict('Payroll needs this built-in rule. Edit its amount instead of expiring it.');
    }
    const allowed = step.from ? step.from : RULE_STATUS_ALL.filter((s) => !step.notFrom?.includes(s));
    if (!allowed.includes(existing.statusLabel)) {
      throw AppError.conflict(`A rule that is "${existing.statusLabel}" cannot be ${step.label}`);
    }
    const updated = await EarningRule.findOneAndUpdate(
      { _id: id, statusLabel: existing.statusLabel },
      { $set: step.to, ...(req.params.action === 'resolve' ? { $unset: { conflictWith: 1 } } : {}) },
      { new: true },
    ).lean();
    if (!updated) throw AppError.conflict('This rule was changed by someone else. Refresh and try again.');
    await auditRule(req, `earning_rule_${req.params.action}`, id, { from: existing.statusLabel, to: step.to.statusLabel }, req.params.action === 'expire' ? 'warning' : undefined);
    res.json({ success: true, data: toRuleShape(updated), message: `Rule ${step.label}` });
  } catch (err) { next(err); }
}

export async function deleteEarningRule(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = parseOrThrow(ruleIdParamsSchema, req.params);
    const existing = await EarningRule.findById(id).lean();
    if (!existing) throw AppError.notFound('Earning rule', id);
    if (existing.seedKey) throw AppError.conflict('Payroll needs this built-in rule, so it cannot be deleted. Edit its amount instead.');
    await EarningRule.deleteOne({ _id: id });
    await EarningRule.updateMany({ conflictWith: existing.name, appliesTo: existing.appliesTo }, { $unset: { conflictWith: 1 } });
    await auditRule(req, 'earning_rule_delete', id, { rule: { name: existing.name, appliesTo: existing.appliesTo, component: existing.component, amount: existing.amount, status: existing.statusLabel } }, 'warning');
    res.json({ success: true, message: 'Earning rule deleted' });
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

const TEMPLATE_FIELDS = ['name', 'hours', 'days', 'dates', 'breakTime', 'headcountTarget', 'scope'] as const;

async function assertUniqueTemplateName(name: string, excludeId?: string) {
  const clash = await ShiftTemplate.findOne({
    appliesTo: 'Picker',
    name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).select('_id').lean();
  if (clash) throw AppError.conflict(`A shift template named "${name}" already exists`);
}

async function assertScopeHasHubs(scope: string) {
  if ((await hubsForScope(scope)).length === 0) {
    throw AppError.badRequest(`Scope "${scope}" matches no active hub. Use "All dark stores" or hub codes separated by commas.`);
  }
}

/** Shared checks on the template as it will be saved. */
async function checkTemplate(t: { hours: string; breakTime?: string; scope?: string; dates?: string[] }, keepDates: string[] = []) {
  const shift = shiftMinutes(t.hours);
  const breakMin = Number(String(t.breakTime ?? '0').match(/\d+/)?.[0] ?? 0);
  if (breakMin >= shift) throw AppError.badRequest('Break must be shorter than the shift');
  const today = hubDateKey(new Date());
  const past = (t.dates ?? []).filter((d) => d < today && !keepDates.includes(d));
  if (past.length) throw AppError.badRequest(`Dates cannot be in the past: ${past.join(', ')}`);
  if (t.scope) await assertScopeHasHubs(t.scope);
}

function auditTemplate(req: Request, action: string, templateId: string, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'shifts',
    action,
    entityType: 'ShiftTemplate',
    entityId: templateId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details,
  });
}

async function loadTemplate(req: Request) {
  const { id } = parseOrThrow(templateIdParamsSchema, req.params);
  const template = await ShiftTemplate.findOne({ _id: id, appliesTo: 'Picker' }).lean();
  if (!template) throw AppError.notFound('Shift template', id);
  return { id, template };
}

export async function createShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const input = parseOrThrow(createShiftTemplateSchema, req.body ?? {});
    const dates = input.dates ?? [];
    const doc = {
      name: input.name,
      appliesTo: 'Picker' as const,
      hours: input.hours,
      dates,
      days: dates.length > 0 ? 'Selected dates' : input.days!,
      breakTime: input.breakTime ?? '30 min',
      headcountTarget: input.headcountTarget,
      scope: input.scope ?? 'All dark stores',
      statusLabel: input.statusLabel === 'Active' ? 'Active' : 'Draft',
      statusTone: input.statusLabel === 'Active' ? 'green' : 'grey',
    };
    await checkTemplate(doc);
    await assertUniqueTemplateName(doc.name);
    const template = await ShiftTemplate.create(doc);
    if (template.statusLabel === 'Active') await syncTemplateSlotsById(String(template._id));
    await auditTemplate(req, 'shift_template_create', String(template._id), { template: doc });
    res.status(201).json({ success: true, data: toShiftShape(template), message: 'Shift template created' });
  } catch (err) { next(err); }
}

export async function updateShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const { id, template: existing } = await loadTemplate(req);
    const patch: Record<string, unknown> = { ...parseOrThrow(updateShiftTemplateSchema, req.body ?? {}) };
    if (Array.isArray(patch.dates)) {
      if ((patch.dates as string[]).length > 0) patch.days = 'Selected dates';
      else if (!patch.days || patch.days === 'Selected dates') {
        if (existing.days === 'Selected dates') throw AppError.badRequest('Pick at least one date, or a weekly pattern like Mon–Sun');
      }
    } else if (patch.days && patch.days !== 'Selected dates') {
      patch.dates = [];
    }
    const merged = { ...existing, ...patch } as typeof existing;
    if (merged.days === 'Selected dates' && (merged.dates?.length ?? 0) === 0) throw AppError.badRequest('Pick at least one date for this shift');
    await checkTemplate({ hours: merged.hours, breakTime: merged.breakTime, scope: patch.scope as string | undefined, dates: patch.dates as string[] | undefined }, existing.dates ?? []);
    if (patch.name) await assertUniqueTemplateName(String(patch.name), id);

    const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
    for (const field of TEMPLATE_FIELDS) {
      if (!(field in patch)) continue;
      const from = existing[field];
      const to = patch[field];
      if (JSON.stringify(from ?? null) !== JSON.stringify(to ?? null)) changes.push({ field, from, to });
    }
    if (changes.length === 0) {
      res.json({ success: true, data: toShiftShape(existing), message: 'No changes' });
      return;
    }
    const $set = Object.fromEntries(changes.map((c) => [c.field, c.to]));
    const updated = await ShiftTemplate.findOneAndUpdate({ _id: id, updatedAt: existing.updatedAt }, { $set }, { new: true }).lean();
    if (!updated) throw AppError.conflict('This template was changed by someone else. Refresh and try again.');
    await syncTemplateSlotsById(id);
    await auditTemplate(req, 'shift_template_update', id, { changes });
    res.json({ success: true, data: toShiftShape(updated), message: 'Shift template updated' });
  } catch (err) { next(err); }
}

export async function activateShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const { id, template } = await loadTemplate(req);
    if (template.statusLabel === 'Active') throw AppError.conflict('This template is already active');
    await checkTemplate({ hours: parseOrThrow(updateShiftTemplateSchema, { hours: template.hours }).hours!, breakTime: template.breakTime, scope: template.scope });
    const updated = await ShiftTemplate.findOneAndUpdate(
      { _id: id, statusLabel: template.statusLabel },
      { $set: { statusLabel: 'Active', statusTone: 'green' } },
      { new: true },
    ).lean();
    if (!updated) throw AppError.conflict('This template was changed by someone else. Refresh and try again.');
    await syncTemplateSlotsById(id);
    await auditTemplate(req, 'shift_template_activate', id, { from: template.statusLabel, to: 'Active' });
    res.json({ success: true, data: toShiftShape(updated), message: 'Shift template activated' });
  } catch (err) { next(err); }
}

export async function duplicateShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const { id, template: source } = await loadTemplate(req);
    const { _id, createdAt, updatedAt, ...rest } = source as any;
    let name = `${source.name} (copy)`.slice(0, 60);
    for (let n = 2; await ShiftTemplate.exists({ appliesTo: 'Picker', name }); n += 1) name = `${source.name} (copy ${n})`.slice(0, 60);
    const copy = await ShiftTemplate.create({ ...rest, name, statusLabel: 'Draft', statusTone: 'grey' });
    await auditTemplate(req, 'shift_template_duplicate', String(copy._id), { sourceId: id, name });
    res.status(201).json({ success: true, data: toShiftShape(copy), message: `Duplicated as "${name}"` });
  } catch (err) { next(err); }
}

/** GET /config/shift-templates/:id/impact — what a delete would cancel, shown in the confirm dialog. */
export async function shiftTemplateImpact(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = await loadTemplate(req);
    res.json({ success: true, data: await templateImpact(id) });
  } catch (err) { next(err); }
}

export async function deleteShiftTemplate(req: Request, res: Response, next: NextFunction) {
  try {
    const { id, template } = await loadTemplate(req);
    const impact = await templateImpact(id);
    const removed = await ShiftTemplate.deleteOne({ _id: id });
    if (removed.deletedCount === 0) throw AppError.notFound('Shift template', id);
    const withdrawn = await deleteTemplateSlots(id);
    await auditTemplate(req, 'shift_template_delete', id, {
      template: { name: template.name, hours: template.hours, days: template.days, scope: template.scope, status: template.statusLabel },
      slotsWithdrawn: withdrawn,
      bookingsCancelled: impact.bookedPickers,
      inProgressLeftRunning: impact.inProgress,
    }, 'warning');
    res.json({ success: true, data: { slotsWithdrawn: withdrawn, bookingsCancelled: impact.bookedPickers, inProgress: impact.inProgress }, message: 'Shift template deleted' });
  } catch (err) { next(err); }
}

