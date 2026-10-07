import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { hasGrant } from '../../config/rbac';
import { auditAdminAction } from '../admin/admin-audit';
import type { PayrollWorkforce } from './workforce-payroll.model';
import * as payroll from './workforce-payroll.service';

const EARN_MODULE: Record<PayrollWorkforce, string> = { rider: 'rider-earn', picker: 'picker-earn' };

function workforceOf(req: Request): PayrollWorkforce {
  const w = String(req.params.workforce || '');
  if (w !== 'picker' && w !== 'rider') throw AppError.badRequest('workforce must be picker or rider');
  return w;
}

function assertGrant(req: Request, workforce: PayrollWorkforce, action: 'view' | 'edit' | 'approve') {
  if (!hasGrant(req.user?.permissions, EARN_MODULE[workforce], action)) {
    throw AppError.forbidden(`You don't have ${action} access to ${workforce} payroll`, 'FORBIDDEN');
  }
}

function actorOf(req: Request) {
  return { id: req.user?.userId ?? null, name: req.user?.name || req.user?.email || null };
}

/** GET /admin/workforce/payroll/:workforce?month=YYYY-MM&q= */
export async function listPayroll(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const workforce = workforceOf(req);
    assertGrant(req, workforce, 'view');
    const month = payroll.parseMonth(req.query.month as string | undefined);
    const result = await payroll.listPayroll(workforce, month, { q: req.query.q as string | undefined });
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
}

/** GET /admin/workforce/payroll/:workforce/:userId?month=YYYY-MM */
export async function getPayroll(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const workforce = workforceOf(req);
    assertGrant(req, workforce, 'view');
    const month = payroll.parseMonth(req.query.month as string | undefined);
    res.json({ success: true, data: await payroll.getPayroll(workforce, req.params.userId, month) });
  } catch (err) { next(err); }
}

/** POST /admin/workforce/payroll/:workforce/:userId/adjustments { month, label, amount } */
export async function addAdjustment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const workforce = workforceOf(req);
    assertGrant(req, workforce, 'edit');
    const month = payroll.parseMonth(req.body?.month);
    const row = await payroll.addAdjustment(workforce, req.params.userId, month, {
      label: req.body?.label,
      amount: Number(req.body?.amount),
    }, actorOf(req));
    await auditAdminAction(req, { module: EARN_MODULE[workforce], action: 'payroll.adjust', entityType: `${workforce}_payroll`, entityId: `${req.params.userId}:${month}`, details: { label: req.body?.label, amount: req.body?.amount } }).catch(() => undefined);
    res.json({ success: true, data: row });
  } catch (err) { next(err); }
}

/** POST /admin/workforce/payroll/:workforce/:userId/approve { month } */
export async function approvePayroll(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const workforce = workforceOf(req);
    assertGrant(req, workforce, 'approve');
    const month = payroll.parseMonth(req.body?.month);
    const row = await payroll.approvePayroll(workforce, req.params.userId, month, actorOf(req));
    await auditAdminAction(req, { module: EARN_MODULE[workforce], action: 'payroll.approve', entityType: `${workforce}_payroll`, entityId: `${req.params.userId}:${month}`, details: { approved: row.approved } }).catch(() => undefined);
    res.json({ success: true, data: row });
  } catch (err) { next(err); }
}

/** POST /admin/workforce/payroll/:workforce/:userId/credit { month } — credits payable to the wallet. */
export async function creditPayroll(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const workforce = workforceOf(req);
    assertGrant(req, workforce, 'approve');
    const month = payroll.parseMonth(req.body?.month);
    const row = await payroll.creditPayroll(workforce, req.params.userId, month, actorOf(req));
    await auditAdminAction(req, { module: EARN_MODULE[workforce], action: 'payroll.credit', entityType: `${workforce}_payroll`, entityId: `${req.params.userId}:${month}`, details: { credited: row.credited } }).catch(() => undefined);
    res.json({ success: true, data: row });
  } catch (err) { next(err); }
}
