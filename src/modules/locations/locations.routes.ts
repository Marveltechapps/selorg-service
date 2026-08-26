import { Router } from 'express';
import { optionalCustomerAuth } from '../../middleware/auth.middleware';
import { suggestions, approximate } from './locations.controller';

const router = Router();

router.get('/suggestions', optionalCustomerAuth, suggestions);
router.get('/approximate', optionalCustomerAuth, approximate);

export default router;
