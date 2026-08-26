import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { HHDItem } from './hhd.models';
import { ITEM_STATUS } from './hhd.constants';

/**
 * GET /items/order/:orderId
 * Query: { status }
 */
export async function getOrderItems(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { orderId } = req.params;
    const { status } = req.query as { status?: string };
    const query: Record<string, unknown> = { orderId };
    if (status) query.status = status;
    const items = await HHDItem.find(query).sort({ createdAt: 1 });
    res.status(200).json({ success: true, count: items.length, data: items });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /items/scan
 * Body: { orderId, itemCode }
 */
export async function scanItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId, itemCode } = req.body as { orderId?: string; itemCode?: string };
    if (!orderId || !itemCode) {
      return next(new AppError('Please provide orderId and itemCode', 400, 'BAD_REQUEST'));
    }
    const item = await HHDItem.findOne({ orderId, itemCode });
    if (!item) {
      return next(new AppError('Item not found', 404, 'NOT_FOUND'));
    }
    item.status = ITEM_STATUS.SCANNED;
    item.scannedAt = new Date();
    await item.save();
    res.status(200).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /items/substitutes
 * Query: { sku, orderId, limit }
 * Stub: returns empty suggestions; integrate substituteSuggestionService if available.
 */
export async function getSubstitutes(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { sku } = req.query as { sku?: string };
    if (!sku) {
      return next(new AppError('sku query parameter is required', 400, 'BAD_REQUEST'));
    }
    // Stub: return empty list until substitution service is wired in
    const suggestions: unknown[] = [];
    res.status(200).json({ success: true, data: suggestions, count: suggestions.length });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /items/:itemId/not-found
 * Body: { notes, substituteSku }
 */
export async function markItemNotFound(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { itemId } = req.params;
    const { notes, substituteSku } = req.body as { notes?: string; substituteSku?: string };
    const item = await HHDItem.findById(itemId);
    if (!item) {
      return next(new AppError(`Item not found with id of ${itemId}`, 404, 'NOT_FOUND'));
    }

    if (substituteSku) {
      item.status = ITEM_STATUS.SUBSTITUTED;
      item.substituteItemCode = substituteSku;
      if (notes) item.notes = notes;
      await item.save();
      res.status(200).json({
        success: true,
        data: item,
        meta: { substituted: true, substituteSku, refundFlagged: false },
      });
      return;
    }

    item.status = ITEM_STATUS.NOT_FOUND;
    if (notes) item.notes = notes;
    await item.save();

    res.status(200).json({
      success: true,
      data: item,
      meta: {
        refundFlagged: false,
        inventoryAdjusted: false,
        catalogSyncEmitted: false,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /items/:itemId
 * Body: { status, location, notes }
 */
export async function updateItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { itemId } = req.params;
    const { status, location, notes } = req.body as {
      status?: string;
      location?: string;
      notes?: string;
    };
    const item = await HHDItem.findById(itemId);
    if (!item) {
      return next(new AppError(`Item not found with id of ${itemId}`, 404, 'NOT_FOUND'));
    }
    if (status) item.status = status as (typeof item.status);
    if (location) item.location = location;
    if (notes) item.notes = notes;
    await item.save();
    res.status(200).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}
