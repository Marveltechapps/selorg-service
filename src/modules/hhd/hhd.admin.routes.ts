import { Router } from 'express';
import { authenticateAdmin, requireRole } from '../../middleware/auth.middleware';
import { adminListBags, adminAssignRack } from './hhd.admin.controller';
import * as floor from './hhd.admin-floor.controller';

const router = Router();
router.use(authenticateAdmin, requireRole('admin', 'super_admin'));

router.get('/bags', adminListBags);
router.patch('/bags/:orderId/rack', adminAssignRack);
router.post('/bags/:orderId/handover', floor.handOver);
router.get('/picking/:orderId/pickers', floor.listPickers);
router.post('/picking/:orderId/start', floor.startPicking);
router.post('/picking/:orderId/complete', floor.completePicking);

export default router;
