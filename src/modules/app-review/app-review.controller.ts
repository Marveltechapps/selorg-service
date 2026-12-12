import { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { resetAppReviewOrders } from './app-review.seed';

function isReviewCaller(req: Request): boolean {
  return req.picker?.isAppReviewDemo === true || req.hhdUser?.isAppReviewDemo === true;
}

/** Restore the same four review orders. Only the dedicated review accounts may call this. */
export async function resetReviewOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!isReviewCaller(req)) {
      throw new AppError('Not found', 404, 'NOT_FOUND');
    }
    const result = await resetAppReviewOrders();
    res.json(ResponseFormatter.success({
      reset: true,
      orderNumbers: result.orderNumbers,
      hubKey: result.hubKey,
    }));
  } catch (error) {
    next(error);
  }
}
