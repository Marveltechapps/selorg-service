import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import { authenticateCustomer } from '../../middleware/auth.middleware';
import * as productsController from './products.controller';
import {
  createReviewSchema,
  productDetailQuerySchema,
  productSearchQuerySchema,
  searchSuggestionsQuerySchema,
} from './products.validation';

const router = Router();

router.get('/search', validate(productSearchQuerySchema, 'query'), productsController.searchProducts);
router.get(
  '/search/suggestions',
  validate(searchSuggestionsQuerySchema, 'query'),
  productsController.searchSuggestions,
);
router.get('/search/trending', productsController.getTrendingSearches);
router.get('/:id/reviews', productsController.listReviews);
router.post('/:id/reviews', authenticateCustomer, validate(createReviewSchema), productsController.createReview);
router.get('/:id', validate(productDetailQuerySchema, 'query'), productsController.getProductDetail);

export default router;
