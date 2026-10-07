import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { hasGrant } from '../../config/rbac';
import { auditAdminAction } from './admin-audit';
import { WorkforcePayoutRun, type PayoutWorkforce } from './workforce-payout-run.model';
import { approvePayoutRun, cycleLabel, generatePayoutRun, lastClosedWeekKey, toRunRow } from './payout-runs.service';
import type { GeneratePayoutRunInput } from './admin-people.validation';

const EARN_MODULE: Record<PayoutWorkforce, string> = { rider: 'rider-earn', picker: 'picker-earn' };

function assertWorkforceGrant(req: Request, workforce: PayoutWorkforce, action: 'view' | 'create' | 'approve') {
  if (!hasGrant(req.user?.permissions, EARN_MODULE[workforce], action)) {
    throw AppError.forbidden(`You don't have ${action} access to ${workforce} payouts`, 'FORBIDDEN');
  }
}

function actorOf(req: Request) {
  return { id: req.user?.userId, name: req.user?.name || req.user?.email || null };
}

/** GET /admin/workforce/payout-runs — runs the caller may see, newest week first. */
export async function listPayoutRuns(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const visible = (['rider', 'picker'] as const).filter((w) => hasGrant(req.user?.permissions, EARN_MODULE[w], 'view'));
    const runs = visible.length
      ? await WorkforcePayoutRun.find({ workforce: { $in: visible } }).select('-lines').sort({ periodStart: -1, workforce: 1 }).limit(104).lean()
      : [];
    const nextWeek = lastClosedWeekKey();
    res.status(200).json({
      success: true,
      data: runs.map(toRunRow),
      total: runs.length,
      meta: { lastClosedWeek: nextWeek, lastClosedCycle: cycleLabel(nextWeek) },
    });
  } catch (error) {
    next(error);
  }
}

/** GET /admin/workforce/payout-runs/:id — run with its per-person lines. */
export async function getPayoutRun(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) throw AppError.badRequest('Invalid payout run id');
    const run = await WorkforcePayoutRun.findById(id).lean();
    if (!run) throw AppError.notFound('Payout run', id);
    assertWorkforceGrant(req, run.workforce, 'view');
    res.status(200).json({
      success: true,
      data: {
        ...toRunRow(run),
        lines: run.lines.map((l) => ({
          userId: String(l.userId), name: l.name, phone: l.phone ?? null, store: l.storeKey ?? null, entries: l.entries,
          gross: l.gross, deductions: l.deductions, net: l.net, onHold: l.onHold, holdReason: l.holdReason ?? null,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
}

/** POST /admin/workforce/payout-runs — lock a closed week's ledger into a run. One run per workforce per week. */
export async function createPayoutRun(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { weekStart, workforce } = req.body as GeneratePayoutRunInput;
    assertWorkforceGrant(req, workforce, 'create');
    const run = await generatePayoutRun(weekStart, workforce, actorOf(req));
    await auditAdminAction(req, {
      module: EARN_MODULE[workforce],
      action: 'payout_run_generate',
      entityType: 'PayoutRun',
      entityId: String(run._id),
      details: { runCode: run.runCode, workforce, weekStart, people: run.people, gross: run.gross, deductions: run.deductions, net: run.net, heldCount: run.heldCount },
    });
    res.status(201).json({ success: true, data: toRunRow(run), message: `${run.runCode} generated` });
  } catch (error) {
    next(error);
  }
}

/** POST /admin/workforce/payout-runs/:id/approve */
export async function approveRun(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const existing = mongoose.isValidObjectId(req.params.id)
      ? await WorkforcePayoutRun.findById(req.params.id).select('workforce').lean()
      : null;
    if (existing) assertWorkforceGrant(req, existing.workforce, 'approve');
    const run = await approvePayoutRun(req.params.id, actorOf(req));
    await auditAdminAction(req, {
      module: EARN_MODULE[run.workforce],
      action: 'payout_run_approve',
      entityType: 'PayoutRun',
      entityId: String(run._id),
      details: { runCode: run.runCode, net: run.net, changes: { status: { from: 'awaiting_approval', to: 'approved' } } },
    });
    res.status(200).json({ success: true, data: toRunRow(run), message: `${run.runCode} approved` });
  } catch (error) {
    next(error);
  }
}
