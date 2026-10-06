import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import { assertDarkStoreAccess, darkStoreCandidates } from '../admin/staff-scope';
import * as svc from './store-audit.service';
import {
  listStoreAuditsQuerySchema,
  type SaveStoreAuditCountsInput,
  type StartStoreAuditInput,
} from './store-audit.validation';

function actor(req: Request): string {
  return req.user?.email || req.user?.userId || 'system';
}

async function scopeIds(req: Request): Promise<mongoose.Types.ObjectId[] | null> {
  const candidates = await darkStoreCandidates(req);
  if (candidates === null) return null;
  return candidates.filter((c) => /^[a-f0-9]{24}$/i.test(c)).map((c) => new mongoose.Types.ObjectId(c));
}

async function loadScoped(req: Request) {
  const audit = await svc.getAudit(req.params.id);
  await assertDarkStoreAccess(req, String(audit.darkStoreId), audit.storeCode);
  return audit;
}

function audit(req: Request, action: string, a: { auditId: string; storeCode: string }, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'ds-audit',
    action,
    entityType: 'StoreAudit',
    entityId: a.auditId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { store: a.storeCode, ...details },
  });
}

export async function listAudits(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const parsed = listStoreAuditsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid query');
    const query = parsed.data;
    if (query.darkStoreId) await assertDarkStoreAccess(req, query.darkStoreId);
    res.json(ResponseFormatter.success(await svc.listAudits(query, await scopeIds(req))));
  } catch (err) { next(err); }
}

export async function getAudit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const a = await loadScoped(req);
    res.json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }));
  } catch (err) { next(err); }
}

export async function startAudit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = req.body as StartStoreAuditInput;
    await assertDarkStoreAccess(req, input.darkStoreId);
    const a = await svc.startAudit(input, actor(req));
    await audit(req, 'audit_start', a, { scope: a.scope, skus: a.items.length });
    res.status(201).json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }, 'Audit started'));
  } catch (err) { next(err); }
}

export async function saveCounts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await loadScoped(req);
    const a = await svc.saveCounts(req.params.id, req.body as SaveStoreAuditCountsInput);
    res.json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }));
  } catch (err) { next(err); }
}

export async function submitAudit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await loadScoped(req);
    const { audit: a, shortfalls } = await svc.submitAudit(req.params.id, actor(req));
    const summary = svc.summarise(a.items);
    await audit(
      req,
      'audit_submit',
      a,
      {
        ...summary,
        adjustments: a.items
          .filter((i) => i.countedQty !== i.systemQty)
          .map((i) => ({ sku: i.sku, from: i.systemQty, counted: i.countedQty, finalQty: i.finalQty })),
        shortfalls,
      },
      summary.discrepancies ? 'warning' : undefined,
    );
    res.json(ResponseFormatter.success({ ...a, summary, shortfalls }, 'Audit submitted'));
  } catch (err) { next(err); }
}

export async function cancelAudit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await loadScoped(req);
    const { reason } = req.body as { reason: string };
    const a = await svc.cancelAudit(req.params.id, actor(req), reason);
    await audit(req, 'audit_cancel', a, { reason });
    res.json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }));
  } catch (err) { next(err); }
}
