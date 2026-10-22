import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import { authenticateCustomer, authenticateAdmin } from '../../middleware/auth.middleware';
import * as orderController from './order.controller';
import { rejectClientPriceEdits } from './order-pricing-guard';
import { cancelOrderSchema, createOrderSchema, listOrdersQuerySchema, rateOrderSchema, updateOrderStatusSchema } from './order.validation';
import * as deliveryChatService from '../delivery-chat/delivery-chat.service';
import { ResponseFormatter } from '../../utils/response';
import type { Request, Response, NextFunction } from 'express';

const router = Router();

router.get('/active', authenticateCustomer, orderController.active);
router.get('/', authenticateCustomer, validate(listOrdersQuerySchema, 'query'), orderController.list);
router.get('/:id', authenticateCustomer, orderController.getDetail);
router.post('/', authenticateCustomer, rejectClientPriceEdits, validate(createOrderSchema), orderController.create);
router.post('/:id/cancel', authenticateCustomer, validate(cancelOrderSchema), orderController.cancel);
router.get('/:id/can-cancel', authenticateCustomer, orderController.canCancel);
router.get('/:id/status', authenticateCustomer, orderController.status);
router.get('/:id/tracking', authenticateCustomer, orderController.tracking);
router.post('/:id/rate', authenticateCustomer, validate(rateOrderSchema), orderController.rate);
// Dashboard/rider status transition — admin-authenticated, matches legacy `authenticateToken` on this route.
router.put('/:id/update-status', authenticateAdmin, validate(updateOrderStatusSchema), orderController.updateStatus);
router.post('/:id/reorder', authenticateCustomer, orderController.reorder);

// ─── Delivery Chat (customer side) ───────────────────────────────────────────
router.get('/:id/chat', authenticateCustomer, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = (req as Request & { customer?: { _id: string } }).customer?._id || '';
    await deliveryChatService.assertCustomerOwnsOrder(customerId, req.params.id);
    const q = req.query as { limit?: string; before?: string };
    const messages = await deliveryChatService.listMessages(req.params.id, {
      limit: q.limit ? Number(q.limit) : 50,
      before: q.before,
    });
    res.json(ResponseFormatter.success(messages));
  } catch (err) { next(err); }
});

router.post('/:id/chat', authenticateCustomer, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = (req as Request & { customer?: { _id: string } }).customer?._id || '';
    await deliveryChatService.assertCustomerOwnsOrder(customerId, req.params.id);
    const { body, clientMessageId } = req.body as { body: string; clientMessageId?: string };
    const result = await deliveryChatService.sendMessage({
      orderId: req.params.id,
      senderType: 'customer',
      senderId: customerId,
      body,
      clientMessageId,
    });
    res.status(result.duplicate ? 200 : 201).json(ResponseFormatter.success(result.message));
  } catch (err) { next(err); }
});

// ─── Admin-authenticated sub-router ──────────────────────────────────────────
// Mounted separately at /api/v1/admin/orders (see app.ts).
export const adminOrderRouter = Router();
// List, detail, and logs live on admin.routes (`adminOrdersRouter`). Registering
// them here as well shadowed that copy because this router is mounted first.
adminOrderRouter.post('/:id/notes', authenticateAdmin, orderController.adminAddNote);
adminOrderRouter.post('/:id/contact', authenticateAdmin, orderController.adminContactCustomer);
adminOrderRouter.put('/:id/update-status', authenticateAdmin, validate(updateOrderStatusSchema), orderController.updateStatus);

export default router;
