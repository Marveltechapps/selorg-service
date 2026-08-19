import { Router } from 'express';
import * as bannersController from './banners.controller';

const router = Router();
router.get('/:id', bannersController.getBannerById);

export default router;
