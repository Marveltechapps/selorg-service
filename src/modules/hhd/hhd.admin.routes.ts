import { Router } from 'express';
import { authenticateAdmin, requireRole } from '../../middleware/auth.middleware';
import { adminListBags, adminAssignRack } from './hhd.admin.controller';

const router = Router();
router.use(authenticateAdmin, requireRole('admin', 'super_admin'));

router.get('/bags', adminListBags);
router.patch('/bags/:orderId/rack', adminAssignRack);

export default router;
