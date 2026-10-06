import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import * as svc from './warehouse-audit.service';
import {
  cancelWarehouseAuditSchema,
  listWarehouseAuditsQuerySchema,
  saveWarehouseAuditCountsSchema,
  startWarehouseAuditSchema,
  warehouseAuditIdParamsSchema,
  type SaveWarehouseAuditCountsInput,
  type StartWarehouseAuditInput,
} from './warehouse-audit.validation';

const router = Router();
router.use(authenticateAdmin);

const byId = validate(warehouseAuditIdParamsSchema, 'params');
const actor = (req: Request) => req.user?.email || req.user?.userId || 'system';

function auditLog(req: Request, action: string, a: { auditId: string; warehouseCode: string }, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'wh-audit',
    action,
    entityType: 'WarehouseAudit',
    entityId: a.auditId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { warehouse: a.warehouseCode, ...details },
  });
}

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

router.get('/', wrap(async (req, res) => {
  const parsed = listWarehouseAuditsQuerySchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid query');
  res.json(ResponseFormatter.success(await svc.listAudits(parsed.data)));
}));

router.post('/', validate(startWarehouseAuditSchema), wrap(async (req, res) => {
  const a = await svc.startAudit(req.body as StartWarehouseAuditInput, actor(req));
  await auditLog(req, 'audit_start', a, { scope: a.scope, skus: a.items.length });
  res.status(201).json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }, 'Audit started'));
}));

router.get('/:id', byId, wrap(async (req, res) => {
  const a = await svc.getAudit(String(req.params.id));
  res.json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }));
}));

router.put('/:id/counts', byId, validate(saveWarehouseAuditCountsSchema), wrap(async (req, res) => {
  const a = await svc.saveCounts(String(req.params.id), req.body as SaveWarehouseAuditCountsInput);
  res.json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }));
}));

router.post('/:id/submit', byId, wrap(async (req, res) => {
  const { audit: a, shortfalls } = await svc.submitAudit(String(req.params.id), actor(req));
  const summary = svc.summarise(a.items);
  await auditLog(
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
}));

router.post('/:id/cancel', byId, validate(cancelWarehouseAuditSchema), wrap(async (req, res) => {
  const { reason } = req.body as { reason: string };
  const a = await svc.cancelAudit(String(req.params.id), actor(req), reason);
  await auditLog(req, 'audit_cancel', a, { reason });
  res.json(ResponseFormatter.success({ ...a, summary: svc.summarise(a.items) }));
}));

export default router;
