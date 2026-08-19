import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import * as categoriesController from './categories.controller';
import { categoryDetailQuerySchema, categoryProductsQuerySchema } from './categories.validation';

const router = Router();

router.get('/', categoriesController.listCategories);
router.get('/:slug/products', validate(categoryProductsQuerySchema, 'query'), categoriesController.getCategoryProductsBySlug);
router.get('/:slug/subcategories', categoriesController.getSubcategoriesByCategorySlug);
router.get('/:id', validate(categoryDetailQuerySchema, 'query'), categoriesController.getCategoryDetail);

export default router;
