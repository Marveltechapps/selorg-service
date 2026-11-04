import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import * as productsService from './products.service';
import type { ProductDetailQuery } from './products.validation';

export async function searchProducts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Query is validated by productSearchQuerySchema on the route (min q length 2).
    const q = String(req.query.q || '').trim();
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const result = await productsService.searchProducts(q, {
      page,
      limit,
      category: req.query.category as string | undefined,
      storeId: req.query.storeId as string | undefined,
    });
    res.status(200).json({ success: true, data: result.products, meta: result.meta });
  } catch (err) {
    next(err);
  }
}

export async function searchSuggestions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 1) { res.status(200).json({ success: true, data: [] }); return; }
    const data = await productsService.searchSuggestions(q);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getTrendingSearches(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await productsService.getTrendingSearches();
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function listReviews(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = req.params.id;
    if (!id) throw AppError.badRequest('Product id required');
    const data = await productsService.listProductReviews(id);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function createReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = req.params.id;
    if (!id) throw AppError.badRequest('Product id required');
    if (!req.customer?._id) throw AppError.unauthorized();
    const data = await productsService.createProductReview(id, req.customer, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getProductDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = req.params.id;
    if (!id) throw AppError.badRequest('Product id required');
    const { storeId } = req.query as ProductDetailQuery;
    const data = await productsService.getProductDetail(id, storeId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}
