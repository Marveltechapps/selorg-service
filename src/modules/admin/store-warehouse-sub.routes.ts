import { Router, type Request, type Response, type NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';

const router = Router();

router.get('/delivery-zones', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { Zone } = await import('./master-data.model');
    const items = await Zone.find({ isActive: true }).sort({ name: 1 }).lean();
    res.json(ResponseFormatter.success(items));
  } catch (err) { next(err); }
});

router.get('/inventories', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const { storeId } = req.query as Record<string, string>;
    const query: Record<string, unknown> = {};
    if (storeId) query.storeId = storeId;
    const [items, total] = await Promise.all([
      StoreInventory.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      StoreInventory.countDocuments(query),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/inventories/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const item = await StoreInventory.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Inventory not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

router.get('/stock-movements', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const items = await StoreInventory.find().sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean();
    res.json(ResponseFormatter.success(items));
  } catch (err) { next(err); }
});

router.get('/grns', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { GRN } = await import('../warehouse/warehouse.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const [items, total] = await Promise.all([
      GRN.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      GRN.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/grns/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { GRN } = await import('../warehouse/warehouse.models');
    const item = await GRN.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'GRN not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

router.get('/putaway', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { PutawayTask } = await import('../production/production.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const [items, total] = await Promise.all([
      PutawayTask.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PutawayTask.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/bins', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { Shelf } = await import('../production/production.models');
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string, 10) || 50);
    const [items, total] = await Promise.all([
      Shelf.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Shelf.countDocuments(),
    ]);
    res.json(ResponseFormatter.success({ items, total, page, limit }));
  } catch (err) { next(err); }
});

router.get('/bins/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { Shelf } = await import('../production/production.models');
    const item = await Shelf.findById(req.params.id).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Bin not found' }); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
});

export default router;
