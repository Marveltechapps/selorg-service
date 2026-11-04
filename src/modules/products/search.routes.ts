import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import { searchProducts, searchSuggestions, getTrendingSearches } from './products.controller';
import { productSearchQuerySchema, searchSuggestionsQuerySchema } from './products.validation';

// Standalone /search router — mirrors routes registered under /products for
// clients that call GET /api/v1/customer/search directly.
const router = Router();

router.get('/', validate(productSearchQuerySchema, 'query'), searchProducts);
router.get('/suggestions', validate(searchSuggestionsQuerySchema, 'query'), searchSuggestions);
router.get('/trending', getTrendingSearches);

export default router;
