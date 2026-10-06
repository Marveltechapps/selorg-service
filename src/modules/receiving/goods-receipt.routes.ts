import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import * as svc from './goods-receipt.service';
import {
  createGoodsReceiptSchema,
  goodsReceiptIdParamsSchema,
  listGoodsReceiptsQuerySchema,
  recordReceiptLinesSchema,
  rejectGoodsReceiptSchema,
  type CreateGoodsReceiptInput,
  type RecordReceiptLinesInput,
} from './goods-receipt.validation';

const router = Router();
router.use(authenticateAdmin);

const actor = (req: Request) => req.user?.email || req.user?.userId || 'system';
const byId = validate(goodsReceiptIdParamsSchema, 'params');

function audit(req: Request, action: string, r: svc.LeanReceipt, details: Record<string, unknown> = {}, severity?: 'warning') {
  return recordAuditLog({
    module: 'inbound',
    action,
    entityType: 'GoodsReceipt',
    entityId: r.grnNumber,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { warehouse: r.warehouseCode, supplier: r.supplierName, invoice: r.invoiceNumber, ...details },
  });
}

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

router.get('/', wrap(async (req, res) => {
  const parsed = listGoodsReceiptsQuerySchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid query');
  res.json(ResponseFormatter.success(await svc.listReceipts(parsed.data)));
}));

router.get('/:id', byId, wrap(async (req, res) => {
  const r = await svc.getReceipt(req.params.id);
  res.json(ResponseFormatter.success({ ...r, totals: svc.receiptTotals(r.lines) }));
}));

router.post('/', validate(createGoodsReceiptSchema), wrap(async (req, res) => {
  const r = await svc.createReceipt(req.body as CreateGoodsReceiptInput, actor(req));
  await audit(req, 'grn_create', r, { lines: r.totals.lines, expectedUnits: r.totals.expected });
  res.status(201).json(ResponseFormatter.success(r, 'GRN created'));
}));

router.post('/:id/start', byId, wrap(async (req, res) => {
  const r = await svc.startReceiving(req.params.id, actor(req));
  await audit(req, 'grn_start', r);
  res.json(ResponseFormatter.success(r));
}));

router.put('/:id/lines', byId, validate(recordReceiptLinesSchema), wrap(async (req, res) => {
  res.json(ResponseFormatter.success(await svc.recordLines(req.params.id, req.body as RecordReceiptLinesInput)));
}));

router.post('/:id/complete', byId, wrap(async (req, res) => {
  const r = await svc.completeReceipt(req.params.id, actor(req));
  await audit(req, 'grn_complete', r, {
    ...r.totals,
    posted: r.lines.filter((l) => (l.acceptedQty ?? 0) > 0).map((l) => ({ sku: l.sku, qty: l.acceptedQty })),
  }, r.totals.shortfall || r.totals.rejected ? 'warning' : undefined);
  res.json(ResponseFormatter.success(r, 'GRN accepted'));
}));

router.post('/:id/reject', byId, validate(rejectGoodsReceiptSchema), wrap(async (req, res) => {
  const { reason } = req.body as { reason: string };
  const r = await svc.rejectReceipt(req.params.id, actor(req), reason);
  await audit(req, 'grn_reject', r, { reason }, 'warning');
  res.json(ResponseFormatter.success(r));
}));

export default router;
