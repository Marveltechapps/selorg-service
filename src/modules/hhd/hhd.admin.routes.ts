import { Router } from 'express';
import { authenticateAdmin, requireRole } from '../../middleware/auth.middleware';
import { adminListBags, adminAssignRack, linkPickerUserToHhd } from './hhd.admin.controller';
import { assignOrder } from './hhd.order.controller';
import { validate } from '../../middleware/validate.middleware';
import { assignOrderBodySchema } from './hhd.validation';
import * as floor from './hhd.admin-floor.controller';

/**
 * Dashboard-authenticated HHD floor routes (`/api/v1/admin/hhd`).
 *
 * Authorization: `authenticateAdmin` + `admin` / `super_admin` roles.
 * Overlapping bag/rack handlers also exist under `/api/v1/hhd/admin` for HHD-token
 * ADMIN/SUPERVISOR operators — both mounts delegate to the same controllers/services.
 * Link + manual assign are exposed here so the Admin Dashboard does not need an HSD login.
 */
const router = Router();
router.use(authenticateAdmin, requireRole('admin', 'super_admin'));

router.get('/bags', adminListBags);
router.patch('/bags/:orderId/rack', adminAssignRack);
router.post('/bags/:orderId/handover', floor.handOver);
router.get('/picking/:orderId/pickers', floor.listPickers);
router.post('/picking/:orderId/start', floor.startPicking);
router.post('/picking/:orderId/complete', floor.completePicking);

/** Body: { hhdUserId: ObjectId | null } — same service as HHD-token admin link. */
router.put('/picker-users/:pickerUserId/link', linkPickerUserToHhd);
/** Body: { userId: HHD ObjectId } — manual assign to an on-shift HSD operator. */
router.put('/orders/:orderId/assign', validate(assignOrderBodySchema), assignOrder);

export default router;
