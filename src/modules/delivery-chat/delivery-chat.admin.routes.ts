import { Router } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { ResponseFormatter } from '../../utils/response';
import * as chat from './delivery-chat.service';
import type { Request, Response, NextFunction } from 'express';

const router = Router();
router.use(authenticateAdmin);

router.get('/conversations', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const conversations = await chat.listOrderChats();
    res.json(ResponseFormatter.success({ conversations }));
  } catch (err) { next(err); }
});

router.get('/orders/:orderId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await chat.getOrderChat(req.params.orderId);
    if (!data) {
      res.status(404).json(ResponseFormatter.notFound('Order chat', req.params.orderId));
      return;
    }
    res.json(ResponseFormatter.success(data));
  } catch (err) { next(err); }
});

router.post('/orders/:orderId/messages', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const adminId = String((req as Request & { user?: { userId?: string; _id?: string } }).user?.userId
      || (req as Request & { user?: { _id?: string } }).user?._id
      || 'admin');
    const { body, clientMessageId } = req.body as { body?: string; clientMessageId?: string };
    const result = await chat.sendMessage({
      orderId: req.params.orderId,
      senderType: 'admin',
      senderId: adminId,
      body: body || '',
      clientMessageId,
    });
    res.status(result.duplicate ? 200 : 201).json(ResponseFormatter.success(result.message));
  } catch (err) { next(err); }
});

export default router;
