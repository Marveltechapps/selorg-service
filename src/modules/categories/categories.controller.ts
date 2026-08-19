import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import * as categoriesService from './categories.service';
import type { CategoryDetailQuery, CategoryProductsQuery } from './categories.validation';

export async function listCategories(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await categoriesService.listCategories()));
  } catch (err) {
    next(err);
  }
}

export async function getCategoryDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { subCategoryId } = req.query as CategoryDetailQuery;
    res.status(200).json(ResponseFormatter.success(await categoriesService.getCategoryDetail(req.params.id, subCategoryId)));
  } catch (err) {
    next(err);
  }
}

export async function getCategoryProductsBySlug(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as CategoryProductsQuery;
    const result = await categoriesService.getCategoryProductsBySlug(req.params.slug, {
      sort: q.sort,
      page: q.page ? Number(q.page) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
      inStock: q.inStock,
      subcategory: q.subcategory,
      storeId: q.storeId,
    });
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

export async function getSubcategoriesByCategorySlug(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await categoriesService.getSubcategoriesByCategorySlug(req.params.slug)));
  } catch (err) {
    next(err);
  }
}
