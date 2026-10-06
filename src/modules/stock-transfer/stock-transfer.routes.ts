import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import * as svc from './stock-transfer.service';
import {
  cancelStockTransferSchema,
  createStockTransferSchema,
  dispatchStockTransferSchema,
  listStockTransfersQuerySchema,
  receiveStockTransferSchema,
  rejectStockTransferSchema,
  stockTransferIdParamsSchema,
  type CreateStockTransferInput,
  type ReceiveStockTransferInput,
} from './stock-transfer.validation';

const router = Router();
router.use(authenticateAdmin);

const byId = validate(stockTransferIdParamsSchema, 'params');
const actor = (req: Request) => req.user?.email || req.user?.userId || 'system';
const units = (t: svc.LeanTransfer) => t.lines.reduce((s, l) => s + l.qty, 0);

function auditLog(req: Request, module: string, action: string, t: svc.LeanTransfer, details: Record<string, unknown> = {}, severity?: 'warning') {
  return recordAuditLog({
    module,
    action,
    entityType: 'StockTransfer',
    entityId: t.transferId,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { from: t.fromCode, to: t.toCode, skus: t.lines.length, units: units(t), ...details },
  });
}

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

router.get('/', wrap(async (req, res) => {
  const parsed = listStockTransfersQuerySchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid query');
  res.json(ResponseFormatter.success(await svc.listTransfers(parsed.data)));
}));

router.get('/:id', byId, wrap(async (req, res) => {
  res.json(ResponseFormatter.success(await svc.getTransfer(String(req.params.id))));
}));

router.post('/', validate(createStockTransferSchema), wrap(async (req, res) => {
  const t = await svc.createTransfer(req.body as CreateStockTransferInput, actor(req));
  await auditLog(req, 'wh-transfer', 'transfer_request', t, { priority: t.priority, reason: t.reason });
  res.status(201).json(ResponseFormatter.success(t, 'Transfer requested'));
}));

router.post('/:id/approve', byId, wrap(async (req, res) => {
  const t = await svc.approveTransfer(String(req.params.id), actor(req), req.user?.role === 'super_admin');
  await auditLog(req, 'wh-transfer-approve', 'transfer_approve', t, { from: 'pending', to: 'approved' });
  res.json(ResponseFormatter.success(t));
}));

router.post('/:id/reject', byId, validate(rejectStockTransferSchema), wrap(async (req, res) => {
  const { reason } = req.body as { reason: string };
  const t = await svc.rejectTransfer(String(req.params.id), actor(req), reason);
  await auditLog(req, 'wh-transfer-approve', 'transfer_reject', t, { reason }, 'warning');
  res.json(ResponseFormatter.success(t));
}));

router.post('/:id/cancel', byId, validate(cancelStockTransferSchema), wrap(async (req, res) => {
  const { reason } = req.body as { reason: string };
  const t = await svc.cancelTransfer(String(req.params.id), actor(req), reason);
  await auditLog(req, 'wh-transfer', 'transfer_cancel', t, { reason }, 'warning');
  res.json(ResponseFormatter.success(t));
}));

router.post('/:id/dispatch', byId, validate(dispatchStockTransferSchema), wrap(async (req, res) => {
  const { vehicleNo } = req.body as { vehicleNo: string };
  const t = await svc.dispatchTransfer(String(req.params.id), actor(req), vehicleNo);
  await auditLog(req, 'wh-transfer', 'transfer_dispatch', t, { vehicleNo, stockDeducted: t.lines.map((l) => ({ sku: l.sku, qty: l.qty })) });
  res.json(ResponseFormatter.success(t));
}));

router.post('/:id/receive', byId, validate(receiveStockTransferSchema), wrap(async (req, res) => {
  const t = await svc.receiveTransfer(String(req.params.id), actor(req), req.body as ReceiveStockTransferInput);
  const short = t.lines.filter((l) => (l.receivedQty ?? l.qty) < l.qty).map((l) => ({ sku: l.sku, sent: l.qty, received: l.receivedQty }));
  await auditLog(req, 'wh-transfer', 'transfer_receive', t, { short }, short.length ? 'warning' : undefined);
  res.json(ResponseFormatter.success(t));
}));

export default router;
