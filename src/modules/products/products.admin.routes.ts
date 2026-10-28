import { Router } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as adminProductsController from './products.admin.controller';
import { createProductSchema, updateProductSchema } from './products.admin.validation';

const router = Router();

router.use(authenticateAdmin);

router.get('/bulk-upload/template', adminProductsController.downloadTemplate);
router.get('/barcodes', adminProductsController.listProductBarcodes);
router.post('/barcodes/ensure', adminProductsController.ensureProductBarcodes);
router.get('/', adminProductsController.listProducts);
router.get('/:id', adminProductsController.getProduct);
router.post('/', validate(createProductSchema), adminProductsController.createProduct);
router.put('/:id', validate(updateProductSchema), adminProductsController.updateProduct);
router.delete('/:id', adminProductsController.deleteProduct);
router.post('/upload-image', adminProductsController.uploadImageMiddleware, adminProductsController.uploadProductImage);
router.post('/bulk-upload', adminProductsController.uploadMiddleware, adminProductsController.bulkUpload);

export default router;
