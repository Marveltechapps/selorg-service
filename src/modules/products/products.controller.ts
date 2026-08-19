import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import * as productsService from './products.service';
import type { ProductDetailQuery } from './products.validation';

export async function getProductDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = req.params.id;
    if (!id) throw AppError.badRequest('Product id required');
    const { storeId } = req.query as ProductDetailQuery;
    const data = await productsService.getProductDetail(id, storeId);
    // Legacy contract: missing/invalid product returns 200 with an inactive stub, not a 404
    // (mobile clients depend on this to show "product unavailable" UI instead of erroring).
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}
