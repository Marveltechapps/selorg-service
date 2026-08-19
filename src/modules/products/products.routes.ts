import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import * as productsController from './products.controller';
import { productDetailQuerySchema } from './products.validation';

const router = Router();

// NOTE: /search, /search/suggestions, /search/trending from the legacy productsController
// are NOT ported here — they belong to the multilingual search subsystem
// (services/search/*, ~1150 lines), which is deferred to its own modules/search pass.
router.get('/:id', validate(productDetailQuerySchema, 'query'), productsController.getProductDetail);

export default router;
